/**
 * A number of one type where another is needed (vscode-free, pure over the text).
 *
 * The value keeps its type and what receives it changes: that never loses anything, whatever the two types are. A cast
 * the other way compiles as well and can cut the number, so none is offered. nemotron adv-focus-r34: a sum of sizes was a
 * `long`, twice, and "convert explicitly: `(int) value`" put the overflow back both times (six turns, `2.00 GB` for
 * `2.01 GB`, then `-2147483648 B`).
 *
 * The same reading serves a wrong result: when the right value does not fit the type it goes through, `narrowings` names
 * every place on its way that makes it smaller, and the data says which type belongs there.
 */
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";
import type { NarrowPlace } from "../types";

const RANK = ["byte", "short", "int", "long", "float", "double"];
const TYPE = "(?:byte|short|int|long|float|double|Byte|Short|Integer|Long|Float|Double)";
export const INT_MAX = 2147483647;
const PRIMITIVE: Record<string, string> = { Byte: "byte", Short: "short", Integer: "int", Long: "long", Float: "float", Double: "double" };
const prim = (t: string): string => PRIMITIVE[t] ?? t;
/** The object form of a type, when the place it goes to has the object form. */
const like = (model: string, t: string): string => (PRIMITIVE[model] ? Object.keys(PRIMITIVE).find((k) => PRIMITIVE[k] === t)! : t);
const floating = (t: string): boolean => /^(?:float|double)$/.test(t);
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface Source { path: string; text: string }
interface Decl { file: Source; line: number; text: string; fixed: string; what: string; name: string; type: string }

const linesOf = (text: string): string[] => text.replace(/\r\n/g, "\n").split("\n");
const codeOf = (text: string): string => blankStringsAndComments(text.replace(/\r\n/g, "\n"));

/** The offset of a javac place. javac counts a tab as going on to the next multiple of eight. */
function offsetOf(code: string, line: number, column: number): number {
	const lines = code.split("\n");
	let at = 0;
	for (let i = 0; i < line - 1; i++) at += (lines[i]?.length ?? 0) + 1;
	const l = lines[line - 1] ?? "";
	let col = 1;
	let k = 0;
	for (; k < l.length && col < column; k++) col = l[k] === "\t" ? (Math.floor((col - 1) / 8) + 1) * 8 + 1 : col + 1;
	return at + k;
}

/** What encloses an offset inside its statement: the innermost call or index, with the argument's place. */
function enclosing(code: string, at: number): { kind: "call"; name: string; qualifier?: string; made: boolean; index: number; count: number; open: number; arg: string } | { kind: "index" } | undefined {
	let depth = 0;
	let commas = 0;
	let argFrom = -1;
	for (let i = at - 1; i >= 0; i--) {
		const c = code[i]!;
		if (c === ")" || c === "]") depth++;
		else if (c === "}" && depth === 0) return undefined;
		else if ((c === ";" || c === "{") && depth === 0) return undefined;
		else if (c === "," && depth === 0) { commas++; if (argFrom < 0) argFrom = i + 1; }
		else if (c === "[" && depth-- === 0) return { kind: "index" };
		else if (c === "(" && depth-- === 0) {
			const before = /(?:(\bnew\s+)|(\b[\w.]+|\))\s*\.\s*)?\b(\w+)\s*(?:<[^<>()]*>\s*)?$/.exec(code.slice(0, i));
			if (!before || /^(?:if|while|for|switch|catch|return|synchronized)$/.test(before[3]!)) {
				if (before && before[3] !== "return") return undefined;
				depth = 0; commas = 0; argFrom = -1;
				continue; // brackets that only group
			}
			let end = at;
			let d = 0;
			let count = commas + 1;
			let argEnd = -1;
			for (; end < code.length; end++) {
				const x = code[end]!;
				if ("([{".includes(x)) d++;
				else if (")]}".includes(x)) { if (d-- === 0) break; }
				else if (x === "," && d === 0) { count++; if (argEnd < 0) argEnd = end; }
			}
			return { kind: "call", name: before[3]!, ...(before[2] ? { qualifier: before[2] } : {}), made: !!before[1], index: commas, count, open: i, arg: code.slice(argFrom < 0 ? i + 1 : argFrom, argEnd < 0 ? end : argEnd).trim() };
		}
	}
	return undefined;
}

const PARAMS = "\\(((?:[^()]|\\([^()]*\\))*)\\)";
/** Declarations of a method, constructor or record by this name, with their parameters. */
function declarations(files: readonly Source[], name: string, made: boolean): Array<{ file: Source; line: number; params: string[]; record: boolean }> {
	return files.flatMap((file) => {
		const code = codeOf(file.text);
		const re = made
			? new RegExp(`\\b(record)\\s+${name}\\s*(?:<[^>]*>)?\\s*${PARAMS}|^[ \\t]*(?:(?:public|private|protected)\\s+)?${name}\\s*${PARAMS}\\s*(?:throws[^{;]*)?\\{`, "gm")
			: new RegExp(`^[ \\t]*(?:(?:public|private|protected|static|final|synchronized|abstract|default)\\s+)*(?:<[^>]+>\\s+)?(?!return\\b|new\\b|else\\b|throw\\b)[\\w.]+(?:\\s*<[^;=()]*>)?(?:\\[\\])*\\s+${name}\\s*${PARAMS}\\s*(?:throws[^{;]*)?[{;]`, "gm");
		return [...code.matchAll(re)].map((m) => {
			const raw = made ? m[2] ?? m[3] ?? "" : m[1] ?? "";
			const from = m.index + /^\s*/.exec(m[0])![0].length;
			return { file, line: code.slice(0, from).split("\n").length, params: splitArgs(raw), record: !!(made && m[1]) };
		});
	});
}

function splitArgs(s: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let from = 0;
	for (let i = 0; i <= s.length; i++) {
		const c = s[i];
		if (c && "<([".includes(c)) depth++;
		else if (c && ">)]".includes(c)) depth--;
		else if (c === undefined || (c === "," && depth === 0)) { if (s.slice(from, i).trim()) out.push(s.slice(from, i).trim()); from = i + 1; }
	}
	return out;
}

/** The declaration on a line with its type changed; undefined when the line does not hold it in that form. */
function retype(file: Source, line: number, name: string, to: string, what: string): Decl | undefined {
	const text = linesOf(file.text)[line - 1];
	const m = text && new RegExp(`\\b(${TYPE})(\\s+${esc(name)}\\b)`).exec(text);
	if (!m) return undefined;
	const type = m[1]!;
	return { file, line, text: text.trim(), fixed: (text.slice(0, m.index) + like(type, to) + text.slice(m.index + type.length)).trim(), what, name, type: prim(type) };
}

/** Where a variable is declared: nearest above the line, else a field below it. */
function variable(file: Source, name: string, before: number, field = false): number | undefined {
	const code = codeOf(file.text).split("\n");
	const re = new RegExp(`\\b${TYPE}\\s+${esc(name)}\\s*(?:=(?!=)|;|,|\\)|:)`);
	const as = new RegExp(`^\\s*(?:(?:private|public|protected|final|static|volatile)\\s+)*${TYPE}\\s+${esc(name)}\\s*(?:=(?!=)|;)`);
	if (!field) {
		// Upwards, only through blocks still open here: another method's parameter of the same name is another variable.
		let depth = 0;
		const ends = code.map((l) => { for (const c of l) depth += c === "{" ? 1 : c === "}" ? -1 : 0; return depth; });
		let least = Infinity;
		for (let n = Math.min(before, code.length); n >= 1; n--) {
			const l = code[n - 1]!;
			if (n < before) least = Math.min(least, ends[n - 1]!);
			const visible = n === before || (ends[n - 1]! <= least && !(/\{.*\}/.test(l) && /\)\s*(?:throws[^{]*)?\{/.test(l)));
			if (visible && re.test(l)) return n;
		}
	}
	const at = code.flatMap((l, i) => (as.test(l) ? [i + 1] : []));
	return at.length === 1 ? at[0] : undefined;
}

/** The method a line is in, by its declaration above it. */
export function methodAt(file: Source, line: number): { name: string; line: number; to: number } | undefined {
	const code = codeOf(file.text).split("\n");
	const re = /^\s*(?:(?:public|private|protected|static|final|synchronized|default)\s+)*(?:<[^>]+>\s+)?(?!return\b|new\b|else\b|throw\b)[\w.]+(?:\s*<[^;=()]*>)?(?:\[\])*\s+(\w+)\s*\([^;]*\{/;
	for (let n = line; n >= 1; n--) {
		const m = re.exec(code[n - 1]!);
		if (!m) continue;
		let depth = 0;
		let opened = false;
		let to = code.length;
		for (let i = n - 1; i < code.length; i++) {
			for (const c of code[i]!) if (c === "{") { depth++; opened = true; } else if (c === "}") depth--;
			if (opened && depth <= 0) { to = i + 1; break; }
		}
		if (to >= line) return { name: m[1]!, line: n, to };
	}
	return undefined;
}

/** Lines that turn the variable into text in a way that depends on its type: `%d` throws on a double, and joined to a text
 *  a whole double prints `524288.0`. */
function asText(file: Source, name: string, from: number, to: number): number[] {
	const raw = linesOf(file.text);
	const code = codeOf(file.text).split("\n");
	const uses = new RegExp(`(?<![\\w"])(?:\\w+\\.)?${esc(name)}\\b(?:\\(\\))?`);
	return raw.flatMap((l, i) => {
		if (i + 1 < from || i + 1 > to || !uses.test(code[i]!)) return [];
		const joined = new RegExp(`"\\s*\\+\\s*(?:\\w+\\.)?${esc(name)}\\b(?!\\s*[*/%-])|(?<![*/%-]\\s*)\\b${esc(name)}(?:\\(\\))?\\s*\\+\\s*"`).test(l);
		return /%[-+0,\d]*d/.test(l) || joined || /\b(?:String\.valueOf|append|Long\.toString|Integer\.toString)\s*\(/.test(code[i]!) ? [i + 1] : [];
	});
}

const nameIn = (d: Decl, here: string): string => (d.file.path === here ? "" : `${d.file.path.split("/").pop()} `);
const q = (s: string): string => `\`${s.length > 220 ? `${s.slice(0, 219)}…` : s}\``;

/** What to change so the value keeps its type. `certain` (said as "line N becomes") only where no result can change by it:
 *  a whole number in a wider whole type, or a comparison. A `double` in place of a whole type prints differently, so that
 *  one is the model's to make, with the lines that print it. */
export function numberTypeHint(from: string, to: string, place: { path: string; line: number; column: number }, text: string, files: readonly Source[]): string | undefined {
	const want = prim(from);
	const has = prim(to);
	if (!RANK.includes(want) || !RANK.includes(has) || RANK.indexOf(want) <= RANK.indexOf(has)) return undefined;
	const here: Source = { path: place.path, text };
	const all = [here, ...files.filter((f) => f.path !== place.path)];
	const code = codeOf(text);
	const src = linesOf(text)[place.line - 1]?.trim() ?? "";
	const at = `line ${place.line}`;
	const why = `The value on ${at} is a \`${from}\``;
	const keep = `Keep the value as it is, without a cast: a cast to \`${has}\` ${floating(want) && !floating(has) ? "cuts off what is after the point" : has === "int" ? `gives a wrong number above ${INT_MAX.toLocaleString("en-US")}` : "can change the number"}.`;

	const compare = /\b(Integer|Long|Float)\.compare\s*\(/.exec(src);
	if (compare) return `${at[0]!.toUpperCase()}${at.slice(1)} compares \`${want}\` values with \`${compare[1]}.compare\`, which takes ${has}s: ${at} becomes ${q(src.replace(new RegExp(`\\b${compare[1]}\\.compare\\s*\\(`, "g"), `${like("Long", want)}.compare(`))}.`;

	// Without a usable column: a stream or sort form on the line that is itself narrower than the value is what takes it.
	const narrowForm = /\b((?:mapTo|flatMapTo|comparing|thenComparing)(Int|Long))\s*\(/.exec(src);
	const inside = (place.column > 0 ? enclosing(code, offsetOf(code, place.line, place.column)) : undefined)
		?? (narrowForm && RANK.indexOf(narrowForm[2]!.toLowerCase()) < RANK.indexOf(want) ? { kind: "call" as const, name: narrowForm[1]!, qualifier: undefined, made: false, index: 0, count: 1, open: 0, arg: "->" } : undefined);
	const said = (d: Decl, receiver: string, scope: [number, number], extra = ""): string => {
		const sure = !floating(want) && !extra;
		const texts = floating(want) && !floating(d.type) ? asText(d.file, d.name, ...scope).filter((n) => n !== d.line).slice(0, 4) : [];
		const then = texts.length ? ` Line${texts.length === 1 ? "" : "s"} ${texts.join(", ")} ${texts.length === 1 ? "prints" : "print"} \`${d.name}\`: \`%d\` stops with an error on a \`${want}\`, and joined to a text it prints \`1024.0\`, so use \`%.0f\` there for a whole number.` : "";
		const change = sure && d.file.path === place.path ? `Line ${d.line} becomes ${q(d.fixed)}.` : `Change ${nameIn(d, place.path)}line ${d.line} to ${q(d.fixed)}.`;
		return `${why}, and ${receiver} is declared \`${d.type}\` ${d.line === place.line && d.file.path === place.path ? "there" : `at ${nameIn(d, place.path)}line ${d.line}`}. ${change}${extra} ${keep}${then}`;
	};

	// A position in a list or a text is an `int` in Java, always: there the value's own declaration is the one to change.
	const position = (arg: string): string | undefined => {
		if (has !== "int" || floating(want) || !/^\w+$/.test(arg)) return undefined;
		const line = variable(here, arg, place.line);
		const d = line === undefined ? undefined : retype(here, line, arg, "int", "variable");
		return d && `\`${arg}\` is declared \`${d.type}\` at line ${d.line} and is used on ${at} as a position, which Java takes only as an \`int\`. Change line ${d.line} to ${q(d.fixed)}.`;
	};
	const counted = /\bfor\s*\(\s*int\s+\w+\s*=\s*(\w+)\s*;/.exec(src)?.[1];
	if (counted) { const p = position(counted); if (p) return p; }
	if (inside?.kind === "index") return `${why}, and an array is indexed and sized with an \`int\` only. Count with an \`int\` there; if the number comes from the data, \`Math.toIntExact(…)\` stops with an error instead of giving a wrong index.`;
	if (inside?.kind === "call") {
		// The lambda's own result is what has the type: the method it is handed to has a form for each type.
		const lambda = /->/.test(inside.arg);
		const sort = /^(comparing|thenComparing)(Int|Long)$/.exec(inside.name);
		const mapTo = /^(mapTo|flatMapTo)(Int|Long)$/.exec(inside.name);
		const form = like("Long", want) === "Integer" ? "Int" : like("Long", want);
		if (sort) return `\`${inside.name}\` compares ${has}s, and the values on ${at} are \`${want}\`s: use \`${sort[1]}${form}\`. Line ${place.line} becomes ${q(src.replace(new RegExp(`\\b${inside.name}\\b`), `${sort[1]}${form}`))}.`;
		if (mapTo && src.includes(inside.name)) {
			const line = src.replace(inside.name, `${mapTo[1]}${form}`);
			const stored = new RegExp(`^((?:final\\s+)?)(${TYPE})(\\s+(\\w+)\\s*=.*\\.\\s*sum\\s*\\(\\s*\\)\\s*;.*)$`).exec(line);
			const wider = stored && RANK.indexOf(prim(stored[2]!)) < RANK.indexOf(want);
			const fixed = wider ? `${stored[1]}${like(stored[2]!, want)}${stored[3]}` : line;
			const m = wider ? methodAt(here, place.line) : undefined;
			const texts = wider && floating(want) ? asText(here, stored[4]!, place.line + 1, m?.to ?? place.line).slice(0, 4) : [];
			return `\`${inside.name}\` gives ${has}s, and the values on ${at} are \`${want}\`s: use \`${mapTo[1]}${form}\`${wider ? ` and keep the sum in a \`${want}\`` : ""}. ${floating(want) ? `Change line ${place.line} to` : `Line ${place.line} becomes`} ${q(fixed)}. ${keep}${texts.length ? ` Line${texts.length === 1 ? "" : "s"} ${texts.join(", ")} print${texts.length === 1 ? "s" : ""} \`${stored![4]}\`: use \`%.0f\` there for a whole number, not \`%d\`.` : ""}`;
		}
		if (!lambda) {
			if (/^(?:get|charAt|substring|remove|set|subList|codePointAt|setLength|deleteCharAt)$/.test(inside.name)) { const p = position(inside.arg); if (p) return p; }
			const own = declarations(all, inside.name, inside.made).filter((d) => d.params.length === inside.count);
			const fits = own.filter((d) => new RegExp(`\\b${TYPE}\\s+\\w+$`).test(d.params[inside.index] ?? "") && prim(new RegExp(`\\b(${TYPE})\\s+\\w+$`).exec(d.params[inside.index]!)![1]!) === has);
			if (fits.length === 1) {
				const f = fits[0]!;
				const name = /(\w+)$/.exec(f.params[inside.index]!)![1]!;
				const count = f.params.length;
				// The declaration may run over several lines: the parameter's own.
				const decl = Array.from({ length: count + 1 }, (_, i) => retype(f.file, f.line + i, name, want, "parameter")).find(Boolean);
				if (decl) {
					const end = methodAt(f.file, decl.line)?.to ?? decl.line;
					let extra = "";
					if (inside.made && !f.record) {
						const field = variable(f.file, name, 0, true);
						const fd = field !== undefined && field !== decl.line ? retype(f.file, field, name, want, "field") : undefined;
						if (fd && RANK.indexOf(fd.type) < RANK.indexOf(want)) extra = ` The field that keeps it has to match: change line ${fd.line} to ${q(fd.fixed)}.`;
					}
					return said(decl, `\`${inside.name}\`'s parameter \`${name}\``, inside.made ? [1, Infinity] : [decl.line, end], extra);
				}
			}
			// Declared in the project in a form this does not read: say both sides, prescribe nothing.
			if (own.length) return `${why}, and \`${inside.name}(…)\` (${nameIn({ file: own[0]!.file } as Decl, place.path)}line ${own[0]!.line}) takes \`${has}\` there. Give that parameter the type \`${want}\`. ${keep}`;
			const whole = !floating(want) && has === "int" ? ` If it has to go in, \`Math.toIntExact(…)\` stops with an error for a number that does not fit instead of passing a wrong one on.` : "";
			return `${why}, and \`${inside.name}(…)\` takes \`${has}\`; it is not declared in this project, so it cannot be changed. Look for the form of it that takes \`${want}\`.${whole} ${keep}`;
		}
	}
	// The statement: what the value is stored in, or handed back as.
	const offset = offsetOf(code, place.line, place.column || 999);
	const start = Math.max(code.lastIndexOf(";", offset - 1), code.lastIndexOf("{", offset - 1), code.lastIndexOf("}", offset - 1)) + 1;
	const until = code.indexOf(";", offset);
	const statement = code.slice(start, until < 0 ? undefined : until).trim();
	const method = methodAt(here, place.line);
	if (/^(?:\w[^=]*->\s*)?return\b/.test(statement) && method && !/->/.test(statement)) {
		const d = retype(here, method.line, method.name, want, "return type");
		if (d) return said(d, `what \`${method.name}\` returns`, [1, 0], floating(want) ? ` What its callers keep it in has to be a \`${want}\` too.` : "");
	}
	const set = /^(?:(?:else|do)\s+)?(?:(?:final\s+)?([\w.<>[\]]+)\s+)?((?:\w+\.)*)(\w+)\s*=(?!=)/.exec(statement.replace(/^(?:if|for|while)\s*\((?:[^()]|\([^()]*\))*\)\s*/, ""));
	if (set) {
		const [, inline, owner, name] = set;
		// `row.size = …`: the field may be declared in another file.
		const found = inline ? [{ file: here, line: variable(here, name!, place.line) }] : owner ? all.map((file) => ({ file, line: variable(file, name!, 0, true) })) : [{ file: here, line: variable(here, name!, place.line) }];
		const hit = found.filter((x) => x.line !== undefined);
		const d = hit.length === 1 ? retype(hit[0]!.file, hit[0]!.line!, name!, want, "variable") : undefined;
		if (d && RANK.indexOf(d.type) < RANK.indexOf(want)) {
			const m = methodAt(d.file, d.line);
			return said(d, `\`${name}\``, owner || !m ? [1, Infinity] : [d.line, m.to]);
		}
	}
	return `${why}, and what it goes to has the type \`${has}\`: ${q(src)}. Give what receives it the type \`${want}\`. ${keep}`;
}

/** Every place between a value's origin and an expression that prints it where it is squeezed into a type it does not fit:
 *  casts, declared types, parameters, return types and `mapToInt`. Followed through names and calls from the expression, so
 *  a narrow type elsewhere in the file is not named. `need` is the type the data asks for. */
export function narrowings(files: readonly Source[], at: { path: string; line: number; expr: string }, need: "long" | "double"): NarrowPlace[] {
	const out: NarrowPlace[] = [];
	const small = need === "double" ? "(?:byte|short|int|long|Integer|Long)" : "(?:byte|short|int|Integer)";
	const add = (file: Source, line: number, fixed: string, why: string) => {
		const text = linesOf(file.text)[line - 1]!.trim();
		const same = out.find((p) => p.path === file.path && p.line === line);
		if (!same) out.push({ path: file.path, line, text, fixed: fixed.trim(), why });
	};
	const now = (file: Source, line: number): string => out.find((p) => p.path === file.path && p.line === line)?.fixed ?? linesOf(file.text)[line - 1]!;
	const seen = new Set<string>();
	const visit = (file: Source, line: number, expr: string, depth: number): void => {
		const key = `${file.path}:${line}:${expr}`;
		if (depth > 6 || seen.has(key)) return;
		seen.add(key);
		const code = codeOf(expr);
		const cast = new RegExp(`\\(\\s*${small}\\s*\\)\\s*`);
		if (cast.test(code)) {
			const whole = now(file, line);
			// A decimal value still has to become whole there, in the wide type; a whole one needs no cast at all.
			const fixed = whole.replace(new RegExp(`${cast.source}((?:Math\\.round\\s*\\()|[\\w.]+)`, "g"), (_, v: string) => {
				if (need === "double" || v.startsWith("Math.round")) return v;
				const name = v.split(".").pop()!;
				const own = variable(file, name, line);
				const type = own === undefined ? undefined : new RegExp(`\\b(${TYPE})\\s+${esc(name)}\\b`).exec(linesOf(file.text)[own - 1]!)?.[1];
				return type && !floating(prim(type)) ? v : `(long) ${v}`;
			});
			add(file, line, fixed.replace(new RegExp(cast.source, "g"), need === "double" ? "" : "(long) "), "casts it");
		}
		// A whole number divided by a whole number is where the decimals go: wider types for what is divided would change
		// every other place that prints it.
		const quotient = need === "double" ? /(?<![\w.)])(\w+)\s*\/\s*(\w+)(?![\w.(])/.exec(code) : undefined;
		const isWhole = (n: string): boolean => {
			if (/^\d+[lL]?$/.test(n)) return true;
			const own = variable(file, n, line);
			const type = own === undefined ? undefined : new RegExp(`\\b(${TYPE})\\s+${esc(n)}\\b`).exec(linesOf(file.text)[own - 1]!)?.[1];
			return !!type && !floating(prim(type));
		};
		if (quotient && !/\d\.\d/.test(code) && isWhole(quotient[1]!) && isWhole(quotient[2]!)) {
			const [, a, b] = quotient;
			const whole = now(file, line);
			const wrapped = new RegExp(`\\(\\s*(?:double|float)\\s*\\)\\s*\\(\\s*${a}\\s*/\\s*${b}\\s*\\)`);
			const bare = new RegExp(`(?<![\\w.)]\\s*)\\b${a}(\\s*/\\s*)${b}\\b`);
			const fixed = wrapped.test(whole) ? whole.replace(wrapped, `(double) ${a} / ${b}`) : whole.replace(bare, `(double) ${a}$1${b}`);
			if (fixed !== whole) {
				const same = out.find((p) => p.path === file.path && p.line === line);
				if (same) same.fixed = fixed.trim(); else add(file, line, fixed, "divides one whole number by another, which cuts off the decimals");
				return;
			}
		}
		if (need === "long" && /\bmapToInt\s*\(/.test(code)) add(file, line, now(file, line).replace(/\bmapToInt\b/g, "mapToLong"), "adds it up as `int`");
		for (const m of code.matchAll(/(?<![\w])(?:(\w+)\s*\.\s*)?(\w+)\s*\(/g)) {
			const open = m.index + m[0].length - 1;
			const args = splitArgs(balanced(code, open));
			const raw = splitArgs(balanced(expr, open));
			for (const d of declarations(files, m[2]!, false).filter((x) => x.params.length === args.length)) {
				const lines = linesOf(d.file.text);
				d.params.forEach((p, i) => {
					const t = new RegExp(`\\b(${small})\\s+(\\w+)$`).exec(p);
					// An argument that is a plain small number (an index, a count) is not the value.
					if (!t || /^[-\d"]/.test(raw[i] ?? "")) return;
					const r = retype(d.file, d.line, t[2]!, need, "parameter");
					if (r && new RegExp(`\\b${esc(m[2]!)}\\b`).test(at.expr)) add(d.file, d.line, r.fixed, `\`${m[2]}\` takes it as \`${t[1]}\``);
				});
				const ret = new RegExp(`\\b(${small})(\\s+${esc(m[2]!)}\\s*\\()`).exec(lines[d.line - 1]!);
				if (ret) add(d.file, d.line, now(d.file, d.line).replace(new RegExp(`\\b${esc(ret[1]!)}(\\s+${esc(m[2]!)}\\s*\\()`), `${need}$1`), `\`${m[2]}\` returns \`${ret[1]}\``);
				// What a method that gives back a number computes is part of the path; one that gives a text ends it.
				if (new RegExp(`\\b${TYPE}\\s+${esc(m[2]!)}\\s*\\(`).test(lines[d.line - 1]!)) {
					const end = methodAt(d.file, d.line)?.to ?? d.line;
					for (let n = d.line; n <= end; n++) { const r = /\breturn\s+(.+?);/.exec(lines[n - 1]!); if (r) visit(d.file, n, r[1]!, depth + 1); }
				}
			}
		}
		for (const m of code.matchAll(/(?<![\w.])([a-z]\w*)\b(?!\s*[(.])/g)) {
			const declared = variable(file, m[1]!, line);
			if (declared === undefined) continue;
			const r = retype(file, declared, m[1]!, need, "variable");
			const scope = methodAt(file, declared)?.to ?? line;
			if (r && new RegExp(`^${small}$`).test(r.type) && declared !== methodAt(file, declared)?.line) {
				const cur = now(file, declared);
				add(file, declared, cur.replace(new RegExp(`\\b${TYPE}(\\s+${esc(m[1]!)}\\b)`), `${need}$1`), `\`${m[1]}\` is \`${r.type}\``);
			}
			const raw = linesOf(file.text);
			for (let n = declared; n <= Math.min(scope, Math.max(line, declared)); n++) {
				const s = new RegExp(`(?<![\\w.])${esc(m[1]!)}\\s*[+*/-]?=(?!=)\\s*(.+?);`).exec(raw[n - 1]!);
				if (s && !/^[-\d.]+[lLdDfF]?$/.test(s[1]!)) visit(file, n, s[1]!, depth + 1);
			}
		}
	};
	const file = files.find((f) => f.path === at.path);
	if (file) visit(file, at.line, at.expr, 0);
	return out.filter((p) => p.fixed !== p.text);
}

function balanced(code: string, open: number): string {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if (code[i] === "(") depth++;
		else if (code[i] === ")" && --depth === 0) return code.slice(open + 1, i);
	}
	return code.slice(open + 1);
}
