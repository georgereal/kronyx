/**
 * The step between a library and the code that hands itself to it (vscode-free). A stream is opened and nobody reads it, a
 * handler is made and nobody starts what calls it: it compiles, it runs, nothing comes out, and no error says why (nemotron
 * excel-focus-r5 T17-T47: the example with the missing call was in every one of those requests). Works on text alone: no
 * language and no library is named here.
 */
import { withoutText } from "./hidden";

const esc = (s: string) => s.replace(/[^\w]/g, "\\$&");
const word = (name: string) => new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`, "g");
const OPENS = String.raw`(?:open\w*|urlopen|create\w*Stream|createInterface|connect|cursor|new\w*(?:Reader|Stream|Channel))`;
const DECLARED = [
	// A typed declaration: `InputStream in = …`, in a try's own brackets too.
	/(?<![\w$.])(?:final\s+)?(?:[a-z][\w]*\.)*[A-Z][\w$]*?(?:Stream|Reader|Channel|Parser|ResultSet|Scanner|Socket)\s+([A-Za-z_$][\w$]*)\s*=(?!=)/g,
	new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:new\s+[\w$.]*(?:Stream|Reader|Parser|Socket)|[\w$.]*\b${OPENS})\s*\(`, "g"),
	new RegExp(String.raw`\bwith\s+[^\n:]*?\b${OPENS}\s*\([^\n]*\)\s+as\s+([A-Za-z_]\w*)`, "g"),
	new RegExp(String.raw`^[ \t]*([A-Za-z_]\w*)\s*=\s*(?:await\s+)?[\w.]*\b${OPENS}\s*\(`, "gm"),
];

/** Where the name can be used: to the end of the block it was declared in. */
function scopeAfter(code: string, at: number, from: number): string {
	const start = code.lastIndexOf("\n", at) + 1;
	const line = code.slice(start, (code.indexOf("\n", at) + 1 || code.length + 1) - 1);
	const byIndent = !/[{;]/.test(line) && !/[;{}]\s*(?:\n|$)/.test(code.slice(from, from + 400));
	if (byIndent) {
		const pad = /^\s*/.exec(line)![0].length;
		const rest = code.slice(start).split("\n");
		const end = rest.findIndex((l, i) => i > 0 && l.trim() && /^\s*/.exec(l)![0].length < pad);
		return code.slice(from, end < 0 ? undefined : start + rest.slice(0, end).join("\n").length);
	}
	let depth = 0;
	for (let i = from; i < code.length; i++) {
		if (code[i] === "{") depth++;
		else if (code[i] === "}" && --depth < 0) return code.slice(from, i);
	}
	return code.slice(from);
}

/** What is opened to be read and never used again, but to close it. */
export function openedUnread(source: string): Array<{ name: string; line: number }> {
	const code = withoutText(source);
	const out = new Map<string, { name: string; line: number }>();
	for (const pattern of DECLARED) for (const m of code.matchAll(pattern)) {
		const name = m[1]!;
		const from = m.index + m[0].length;
		if (/Output|Print|Write/.test(m[0])) continue;
		const rest = scopeAfter(code, m.index, from)
			.replace(new RegExp(`(?<![\\w$.])${esc(name)}\\s*\\??\\.\\s*(?:close|destroy|end)\\w*\\s*\\(\\s*\\)`, "g"), "")
			.replace(new RegExp(`(?<![\\w$.])${esc(name)}\\s*(?:!==?|===?|is(?:\\s+not)?)\\s*(?:null|None|undefined)\\b`, "g"), "");
		if (word(name).test(rest)) continue;
		const line = code.slice(0, m.index + m[0].indexOf(name)).split("\n").length;
		out.set(`${name}:${line}`, { name, line });
	}
	return [...out.values()].sort((a, b) => a.line - b.line);
}

/** The example of a library guide, and the names the guide itself speaks of. */
export function exampleOf(guide: string): { code: string; names: Set<string> } | undefined {
	const at = guide.indexOf("\nAn example of its use");
	if (at < 0) return undefined;
	const code = guide.slice(guide.indexOf("\n", at + 1) + 1).replace(/^What it calls there:$/m, "");
	return { code, names: new Set(guide.slice(0, at).match(/[A-Za-z_$][\w$]*/g) ?? []) };
}

interface Statement { text: string; set?: string; calls: string[]; on?: string }
/** The example as statements: a line that leaves a bracket open goes on in the next. */
function statementsOf(code: string): Statement[] {
	const bare = withoutText(code).split("\n");
	const raw = code.split("\n");
	const out: Statement[] = [];
	let text = "", seen = "", depth = 0;
	bare.forEach((l, i) => {
		text += `${text ? " " : ""}${raw[i]!.trim()}`;
		seen += `${seen ? " " : ""}${l.trim()}`;
		for (const c of l) if (c === "(" || c === "[") depth++; else if (c === ")" || c === "]") depth--;
		if (depth > 0) return;
		depth = 0;
		if (seen.trim()) out.push({
			text: text.replace(/\s*\{$/, ""),
			set: /(?:^|[\s(])([A-Za-z_$][\w$]*)(?:\s*:\s*[\w$<>.[\]]+)?\s*=(?![=>])/.exec(seen)?.[1],
			calls: [...seen.matchAll(/([A-Za-z_$][\w$]*)\s*(?:<[\w$<>, ]*>)?\s*\(/g)].map((m) => m[1]!).filter((n) => !/^(?:if|for|while|switch|catch|return|try|with|function|async|await|def|elif|except|print|super)$/.test(n)),
			on: /^(?:await\s+|return\s+)?([A-Za-z_$][\w$]*)\s*\./.exec(seen.trim())?.[1],
		});
		text = ""; seen = "";
	});
	return out;
}
/** Functions the example writes itself: calling them is not a step of the library's. */
const declaredIn = (code: string) => new Set([...withoutText(code).matchAll(/\b(?:function|def)\s+([\w$]+)|(?:public|private|protected|static)[\w$<>,.[\] ]*\s([\w$]+)\s*\(/g)].map((m) => (m[1] ?? m[2])!));

/** Whether every value the code gets from this call is given to another call. */
function handedOn(code: string, call: string): boolean {
	const made = [...code.matchAll(new RegExp(`([A-Za-z_$][\\w$]*)\\s*(?::\\s*[\\w$<>.[\\]]+\\s*)?=(?![=>])[^;=\\n]*?(?<![\\w$])${esc(call)}\\s*\\(`, "g"))];
	return made.length > 0 && made.every((m) => new RegExp(`[(,]\\s*${esc(m[1]!)}\\s*[,)]`).test(code.slice(m.index + m[0].length)));
}

/** The statements by which the example sets going what the code made and left: the ones that take the value made by a call
 *  both have, with what they are called on. Undefined when the code has one of those calls, or the example shows none. */
export function missingLink(source: string, guides: readonly string[], /** Instead: what the example hands the value to is made in another way than the code makes it. */ otherwise = false): string[] | undefined {
	const code = withoutText(source);
	const has = (name: string) => new RegExp(`(?<![\\w$])${esc(name)}\\s*\\(`).test(code);
	for (const guide of [...guides].reverse()) {
		const ex = exampleOf(guide);
		if (!ex) continue;
		const all = statementsOf(ex.code);
		const own = declaredIn(ex.code);
		const steps = (s: Statement) => s.calls.filter((c) => !own.has(c));
		for (const seed of all) {
			const value = seed.set;
			// Both make it, and it is the library's.
			if (!value || !seed.calls.some((c) => has(c) && ex.names.has(c))) continue;
			const given = new RegExp(`[(,]\\s*${esc(value)}\\s*[,)]`);
			// The call it is handed to is the one that counts: what stands in front of it may be in the code already.
			const handedTo = new RegExp(`([\\w$]+)\\s*\\((?:[^()]*,)?\\s*${esc(value)}\\s*[,)]`);
			const given_ = all.filter((s) => s !== seed && given.test(withoutText(s.text)) && !s.calls.some((c) => own.has(c)));
			const takers = given_.filter((s) => { const c = handedTo.exec(withoutText(s.text))?.[1]; return !!c && !has(c); });
			if (otherwise) {
				const to = new Set(given_.filter((s) => !takers.includes(s)).flatMap((s) => (s.on ? [s.on] : [])));
				const made = all.filter((s) => s.set && to.has(s.set) && steps(s).length && !steps(s).some(has));
				if (made.length) return made.map((s) => s.text);
				continue;
			}
			if (takers.length < given_.length) continue;
			// The code hands on what it made there: it goes its own way, and is not left lying (nemotron excel-focus-r6: a package
			// given to the row reader, and the example of another class would have loaded the whole file with it).
			if (seed.calls.some((c) => has(c) && ex.names.has(c) && handedOn(code, c))) continue;
			// Driven itself: `parser.feed(text)`. What only sets it up does not start it.
			const driven = takers.length ? [] : all.filter((s) => s.on === value && !/^(?:on|once|set\w*|add\w*|register\w*|use|subscribe)$/.test(s.calls[0] ?? "on") && !s.set);
			if (driven.some((s) => steps(s).some(has))) continue;
			const on = new Set(takers.flatMap((s) => (s.on ? [s.on] : [])));
			const chain = new Set([...takers, ...driven, ...all.filter((s) => (s.on && on.has(s.on)) || (s.set && on.has(s.set)))]);
			for (const s of [...chain]) for (const d of all) if (d.set && d !== seed && steps(d).length && !steps(d).some(has) && new RegExp(`[(,]\\s*${esc(d.set)}\\s*[,)]`).test(withoutText(s.text))) chain.add(d);
			const lacking = all.filter((s) => chain.has(s) && steps(s).some((c) => !has(c)));
			if (lacking.length) return lacking.map((s) => s.text).slice(0, 8);
		}
	}
	return undefined;
}

/** What goes with a run that gave nothing: only what the text shows for certain. */
export function linkNote(files: ReadonlyArray<{ path: string; text: string }>, guides: readonly string[]): string {
	const name = (p: string) => p.split("/").pop()!;
	const unread = files.flatMap((f) => openedUnread(f.text).map((u) => `${name(f.path)} line ${u.line} opens \`${u.name}\`, and nothing reads it: no later line uses it.`)).slice(0, 3);
	const link = files.length ? missingLink(files.map((f) => f.text).join("\n"), guides) : undefined;
	const step = link ? `The library's example goes on with calls that ${files.length === 1 ? `${name(files[0]!.path)} does` : "your code does"} not have:\n${link.map((l) => `    ${l}`).join("\n")}` : "";
	const other = files.length && !link ? missingLink(files.map((f) => f.text).join("\n"), guides, true) : undefined;
	const differs = other ? `One step is not as in the library's example, which has here:\n${other.map((l) => `    ${l}`).join("\n")}` : "";
	return [...unread, step, differs].filter(Boolean).join("\n");
}

const WARNS = /\b(?:more memory|slower|inefficient|not recommended|discouraged|deprecated|should not be used|do not use|not thread-?safe|insecure|unsafe|beware|caution|warning|not closed|does not close|read[/-](?:and[ -])?write|for writing|write (?:permission|access)|overwrit\w+|truncat\w+)\b/i;
/** A form that says how it opens, or only reads. */
const OPENS_TO_READ = /read-only|for reading|\bread only|\b(?:access|mode)\b/i;
const kind = (type: string) => /([A-Z][a-z0-9]*)$/.exec(type.replace(/<.*/, ""))?.[1];

/** Calls of the code that the library's own notes warn about. Where several forms share a name, only the one whose argument
 *  types the code shows for certain. */
export function warnedCalls(source: string, guides: readonly string[]): Array<{ line: number; call: string; doc: string; others: Array<{ call: string; doc: string }> }> {
	const code = withoutText(source);
	const forms = new Map<string, { owner?: string; name: string; params: string[]; doc: string; call: string }>();
	for (const g of guides) {
		const at = g.indexOf("\nAn example of its use");
		const text = at < 0 ? g : g.slice(0, at);
		for (const m of text.matchAll(/^\s+`(?:new )?([\w$.]+)\(([^()]*)\)`: ([^\n]+)$/gm)) {
			const parts = m[1]!.split(".");
			const name = parts.pop()!;
			forms.set(m[0].trim(), { owner: parts.pop(), name, params: m[2]!.trim() ? m[2]!.split(",").map((p) => p.trim()) : [], doc: m[3]!, call: m[0].trim().replace(/`: [^\n]*$/, "").slice(1) });
		}
	}
	// Static ways to get a part that stand only in its member list: the one that opens for reading is often the last of them.
	for (const g of guides) {
		let owner: string | undefined;
		const lines = g.split("\n");
		lines.forEach((l, i) => {
			owner = /^([A-Z][\w$.]*)(?: \([^)]*\))?:$/.exec(l)?.[1] ?? (/^\S/.test(l) ? undefined : owner);
			const m = owner ? /^ {2}static (?:[\w$.<>[\], ?]+ )?([\w$]+)\(([^()]*)\)$/.exec(l) : null;
			const doc = /^ {6}(\S.*)$/.exec(lines[i + 1] ?? "")?.[1];
			if (!m || !doc || [...forms.values()].some((f) => f.owner === owner && f.name === m[1] && f.params.join() === m[2]!.split(",").map((p) => p.trim()).join())) return;
			const call = `${owner}.${m[1]}(${m[2]})`;
			forms.set(call, { owner: owner!.split(".").pop(), name: m[1]!, params: m[2]!.trim() ? m[2]!.split(",").map((p) => p.trim()) : [], doc, call });
		});
	}
	const all = [...forms.values()];
	const typeOf = (arg: string): string | undefined => {
		const a = arg.trim();
		if (/^new\s/.test(a)) return /^new\s+([\w$.]+)/.exec(a)?.[1]?.split(".").pop();
		if (!/^[A-Za-z_$][\w$]*$/.test(a)) return undefined;
		return new RegExp(`(?<![\\w$])([A-Z][\\w$]*(?:<[^;=()]*>)?)\\s+${esc(a)}\\s*[=;,):]`).exec(code)?.[1] ?? new RegExp(`(?<![\\w$])${esc(a)}\\s*:\\s*([A-Z][\\w$]*)`).exec(code)?.[1];
	};
	const out: ReturnType<typeof warnedCalls> = [];
	for (const f of all.filter((x) => WARNS.test(x.doc))) {
		const alike = all.filter((x) => x.name === f.name && x.owner === f.owner && x.params.length === f.params.length);
		for (const m of code.matchAll(new RegExp(`(?<![\\w$])${f.owner ? `${esc(f.owner)}\\s*\\.\\s*` : "(?:new\\s+|\\.)?"}${esc(f.name)}\\s*\\(([^()]*)\\)`, "g"))) {
			const args = m[1]!.trim() ? source.slice(m.index + m[0].length - 1 - m[1]!.length, m.index + m[0].length - 1).split(",") : [];
			if (args.length !== f.params.length) continue;
			const fits = args.every((a, i) => { const have = typeOf(a); const want = f.params[i]!.split(/\s+/)[0]!; return !!have && !!kind(want) && kind(have) === kind(want); });
			if (alike.length > 1 && !fits) continue;
			out.push({ line: code.slice(0, m.index).split("\n").length, call: f.call, doc: f.doc, others: all.filter((x) => x !== f && x.name === f.name && x.owner === f.owner).sort((a, b) => Number(OPENS_TO_READ.test(`${b.call} ${b.doc}`)) - Number(OPENS_TO_READ.test(`${a.call} ${a.doc}`))) });
		}
	}
	return out.filter((o, i) => out.findIndex((x) => x.call === o.call) === i);
}

/** What a form does, and what it warns of, without its parameter list. */
const clauses = (doc: string) => doc.replace(/\s*(?:Parameters:|@\w+|\(\d+ more in)[^]*$/, "").slice(0, 300);

/** The sentences of a note that warn, with the one before for what it is about. */
export function warnNote(files: ReadonlyArray<{ path: string; text: string }>, guides: readonly string[]): string {
	return files.flatMap((f) => warnedCalls(f.text, guides).map((w) => {
		const said = w.doc.split(/(?<=[.;])\s+(?=[A-Z@])/).filter((s) => WARNS.test(s)).join(" ");
		return `${f.path.split("/").pop()} line ${w.line} calls \`${w.call}\`. The library's documentation says of it: "${said}"${w.others.length ? ` Its other forms: ${w.others.slice(0, 3).map((o) => `\`${o.call}\`: "${clauses(o.doc)}"`).join("; ")}.` : ""}`;
	})).slice(0, 3).join("\n");
}

/** What an implementer has to reckon with: a call that does not come, or comes with nothing in it, or in pieces. */
const RELIES = /\b(?:missing|sparse|may be (?:null|empty|missing|undefined|none|absent)|(?:is|are) not called|not be called|only called|called (?:more than once|several times|multiple times|repeatedly)|any order|in (?:parts|pieces|chunks)|split (?:in|into|across))\b/i;

/** Notes on a method the library calls, for the line where the code implements it. qwen excel-qwen-kimi-r1: "missing or empty
 *  cells may result in sparse calls to cell" was in every request, 9,000 characters from the code it was about. */
export function implementedNote(files: ReadonlyArray<{ path: string; text: string }>, guides: readonly string[]): string {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const g of guides) {
		let owner: string | undefined;
		const lines = g.split("\n");
		lines.forEach((l, i) => {
			if (/^\S/.test(l)) owner = /^`([\w$.]+)` is an? (?:interface|(?:abstract )?class|protocol)\b.*\b(?:implement|extend|subclass)/.exec(l)?.[1]?.split(".").pop();
			const name = owner ? /^ {2}`?(?:[\w$.<>[\], ?]+ )?([\w$]+)\([^`]*\)/.exec(l)?.[1] : undefined;
			const doc = /^ {6}(\S.*)$/.exec(lines[i + 1] ?? "")?.[1];
			if (!name || !doc || seen.has(`${owner}.${name}`)) return;
			const said = doc.split(/(?<=[.;])\s+(?=[A-Z@])/).filter((s) => RELIES.test(s) && !/^@|^Parameters:/.test(s));
			if (!said.length) return;
			for (const f of files) {
				const code = withoutText(f.text);
				if (!new RegExp(`\\b(?:implements|extends)\\b[^{]*(?<![\\w$])${esc(owner!)}(?![\\w$])|\\bclass\\s+\\w+\\([^)]*(?<![\\w$])${esc(owner!)}(?![\\w$])`).test(code)) continue;
				const at = new RegExp(`^[ \\t]*(?!return\\b|new\\b|await\\b)(?:def\\s+|(?:[\\w$<>[\\],.?@]+\\s+)*)${esc(name)}\\s*\\([^;]*?\\)[^;{]*(?:\\{|:)`, "m").exec(code);
				if (!at) continue;
				seen.add(`${owner}.${name}`);
				const line = code.slice(0, at.index + at[0].length).split("\n").length;
				out.push(`Your \`${name}\` in ${f.path.split("/").pop()} (line ${line}) is called by the library, whose documentation says of \`${owner}.${name}\`: "${said.join(" ").slice(0, 500)}"`);
				break;
			}
		});
	}
	return out.slice(0, 3).join("\n");
}
