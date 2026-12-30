/**
 * Three ways a value or a row goes wrong that no compiler reports (vscode-free, pure over the text). Each is read from the
 * code only after the output has shown its effect; the caller says what was printed.
 *
 * nemotron adv-focus-r37: `Math.round(Float.parseFloat(v) * 1024 * 1024 * 1024)` stopped at 2147483647, `catch (…) { return
 * 0L; }` made `not-a-size` a row of `0 B`, and `reader.read()` ran before and inside the capture. About 466k counted tokens
 * went by on them, with a counter nobody reads named as the likely cause.
 */
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";
import type { FallbackValue, NarrowPlace, RepeatedCall } from "../types";
import { methodAt, type Source } from "./numberType";

const linesOf = (text: string): string[] => text.replace(/\r\n/g, "\n").split("\n");
const codeOf = (text: string): string[] => blankStringsAndComments(text.replace(/\r\n/g, "\n")).split("\n");
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text of the brackets that open at `open`. */
function inside(code: string, open: number): string | undefined {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if (code[i] === "(") depth++;
		else if (code[i] === ")" && --depth === 0) return code.slice(open + 1, i);
	}
	return undefined;
}

/** Whether an expression is a `float` in Java's arithmetic: something in it is, and nothing in it is a `double`. */
function isFloat(expr: string, method: readonly string[]): boolean {
	const declared = (type: string) => [...expr.matchAll(/(?<![\w.])([a-z]\w*)\b(?!\s*\()/g)].some((m) => method.some((l) => new RegExp(`\\b${type}\\s+${m[1]}\\b`, "i").test(l)));
	if (/\bDouble\b|\bdouble\b|\bMath\.(?!round)\w+|\bdoubleValue\b|\d\.\d*(?![\dfF])|\.\d+(?![\dfF])|\d[dD]\b/.test(expr) || declared("double")) return false;
	return /\bFloat\.(?:parseFloat|valueOf)\b|\bfloatValue\b|\(\s*float\s*\)|\d[fF]\b/.test(expr) || declared("float");
}

/** Every place where a decimal number becomes an `int`: there Java stops at 2147483647 instead of wrapping round. */
export function saturatingInts(files: readonly Source[]): NarrowPlace[] {
	return files.flatMap((file) => {
		const raw = linesOf(file.text);
		const code = codeOf(file.text);
		return code.flatMap((l, i): NarrowPlace[] => {
			const m = methodAt(file, i + 1);
			const body = m ? code.slice(m.line - 1, m.to) : code;
			for (const r of l.matchAll(/\bMath\.round\s*\(/g)) {
				const arg = inside(l, r.index + r[0].length - 1);
				if (arg === undefined || !isFloat(arg, body)) continue;
				const text = raw[i]!.trim();
				// Only where the whole change is on this line; a `float` variable is changed where it is declared.
				const fixed = /\bFloat\.(?:parseFloat|valueOf)\s*\(/.test(arg) ? text.replace(/\bFloat\.(?:parseFloat|valueOf)\s*\(/g, "Double.parseDouble(") : text.replace(/\bMath\.round\s*\(/, "Math.round((double) ");
				return [{ path: file.path, line: i + 1, text, fixed, why: "rounds a `float`, and `Math.round` of a `float` gives an `int` (of a `double` it gives a `long`)" }];
			}
			const cast = /\(\s*int\s*\)\s*\(?/.exec(l);
			if (cast) {
				const rest = l.slice(cast.index + cast[0].length);
				const doubles = body.flatMap((x) => [...x.matchAll(/\b(?:double|float)\s+(\w+)/g)].map((x2) => x2[1]!));
				// The cast takes the bracket behind it, or the one name or call behind it.
				const operand = cast[0].endsWith("(") ? inside(l, cast.index + cast[0].length - 1) ?? "" : /^[\w.]+(?:\([^()]*\))?/.exec(rest)?.[0] ?? "";
				if (/\b(?:Double|Float)\.parse|\bdoubleValue\b|\d\.\d/.test(operand) || doubles.some((d) => new RegExp(`(?<![\\w.])${esc(d)}\\b`).test(operand))) {
					const text = raw[i]!.trim();
					return [{ path: file.path, line: i + 1, text, fixed: text.replace(/\(\s*int\s*\)/, "(long)"), why: "casts a decimal number to `int`" }];
				}
			}
			return [];
		});
	});
}

/** Methods that answer with a fixed number when the text they are given cannot be read, and the tests in the program that a
 *  fallback of the other sign would meet. */
export function fallbackValues(files: readonly Source[]): FallbackValue[] {
	const out: FallbackValue[] = [];
	for (const file of files) {
		const code = codeOf(file.text);
		const whole = code.join("\n");
		for (const c of whole.matchAll(/\bcatch\s*\(\s*(?:final\s+)?(?:[\w.]+\s*\|\s*)*(?:NumberFormatException|IllegalArgumentException|RuntimeException|Exception)\s*(?:\|\s*[\w.]+\s*)*\w+\s*\)\s*\{\s*return\s+(-?\d+(?:\.\d+)?)[lLdDfF]?\s*;\s*\}/g)) {
			const line = whole.slice(0, c.index + c[0].search(/\breturn\b/)).split("\n").length;
			const m = methodAt(file, line);
			if (!m) continue;
			const same = out.find((x) => x.path === file.path && x.method === m.name && x.value === Number(c[1]));
			if (same) same.lines.push(line);
			else out.push({ path: file.path, method: m.name, value: Number(c[1]), lines: [line], tests: [] });
		}
	}
	for (const f of out) {
		// What the result is called where it is kept, or that name as a field elsewhere: `long bytes = parse(x)`, `row.bytes < 0`.
		const names = new Set(files.flatMap((x) => codeOf(x.text).flatMap((l) => [...l.matchAll(new RegExp(`\\b(\\w+)\\s*=\\s*(?:\\w+\\.)?${esc(f.method)}\\s*\\(`, "g"))].map((m) => m[1]!))));
		for (const file of files) codeOf(file.text).forEach((l, i) => {
			const t = /\bif\s*\(\s*(?:\w+\.)*(\w+)(?:\(\))?\s*(<\s*0|==\s*-1|<=\s*-1)[lL]?\s*[)|&]/.exec(l);
			if (t && names.has(t[1]!) && f.value >= 0) f.tests.push({ path: file.path, line: i + 1, text: linesOf(file.text)[i]!.trim() });
		});
	}
	return out;
}

/** The same call made twice in one method, both times on the way through it, to a method of the project that prints. */
export function repeatedPrintCalls(files: readonly Source[], others: readonly Source[] = []): RepeatedCall[] {
	const prints = (name: string): { path: string; line: number } | undefined => {
		for (const file of [...files, ...others]) {
			const code = codeOf(file.text);
			for (let i = 0; i < code.length; i++) {
				if (!new RegExp(`\\bvoid\\s+${esc(name)}\\s*\\(`).test(code[i]!)) continue;
				const m = methodAt(file, i + 1);
				if (m?.line !== i + 1) continue;
				const at = code.slice(i, m.to).findIndex((l) => /\bSystem\.out\s*\.\s*print/.test(l));
				if (at >= 0) return { path: file.path, line: i + at + 1 };
			}
		}
		return undefined;
	};
	/** The body of a method of these files, by its name alone. */
	const bodyOf = (name: string): string | undefined => {
		for (const file of files) {
			const code = codeOf(file.text);
			for (let i = 0; i < code.length; i++) {
				if (!new RegExp(`^\\s*(?:(?:public|protected|private|static|final|synchronized)\\s+)*[\\w<>\\[\\],.?]+(?:\\s*<[^>]*>)?\\s+${esc(name)}\\s*\\(`).test(code[i]!) || /^\s*(?:return|new|throw|else)\b/.test(code[i]!)) continue;
				const m = methodAt(file, i + 1);
				if (m?.line === i + 1) return code.slice(i, m.to).join("\n");
			}
		}
		return undefined;
	};
	/** The method a piece of code is handed to runs it, and whether it catches what is printed meanwhile. */
	const runner = (name: string): { catches: boolean } | undefined => {
		const body = bodyOf(name);
		return body && /\.\s*(?:run|call|get|accept|execute)\s*\(/.test(body) ? { catches: /\bSystem\.setOut\s*\(\s*(?:new\b|\w+\s*\))/.test(body) } : undefined;
	};
	return files.flatMap((file) => {
		const code = codeOf(file.text);
		const raw = linesOf(file.text);
		const calls: Array<{ line: number; text: string; key: string; name: string; in: number; blocks: string; caught: boolean }> = [];
		const open: string[] = [];
		const catching: boolean[] = [];
		/** What is called, whichever way it is written: `reader.read()` with `reader = new R(p)` is `new R(p).read()` (nemotron
		 *  adv-focus-r40 T8-T14: once in each form, and nothing was said). */
		const keyOf = (receiver: string, name: string, args: string, from: number, at: number): string => {
			const made = /^\w+$/.test(receiver) ? code.slice(from - 1, at).map((l, i) => { const m = new RegExp(`\\b${receiver}\\s*=\\s*new\\s+(\\w+)\\s*(?:<[^>]*>)?\\s*\\(`).exec(l); return m ? { cls: m[1]!, args: inside(raw[from - 1 + i]!, raw[from - 1 + i]!.indexOf("(", raw[from - 1 + i]!.search(new RegExp(`\\bnew\\s+${m[1]}\\b`)))) } : undefined; }).filter((x) => x !== undefined) : [];
			const fresh = /^new\s+(\w+)\s*(?:<[^>]*>)?\s*(\([\s\S]*\))$/.exec(receiver);
			const of = made.length === 1 && made[0]!.args !== undefined ? `${made[0]!.cls}(${made[0]!.args})` : fresh ? `${fresh[1]}${fresh[2]}` : receiver;
			return `${of}.${name}(${args})`.replace(/\s+/g, "");
		};
		code.forEach((l, i) => {
			const where = methodAt(file, i + 1);
			// A block that always runs (try, finally, none) does not make a call conditional.
			const put = (receiver: string, name: string, args: string, caught: boolean, text: string) => { if (where) calls.push({ line: i + 1, text, key: keyOf(receiver, name, args, where.line, i + 1), name, in: where.line, blocks: `${open.filter(Boolean).join("/")}/`, caught: caught || catching.some(Boolean) }); };
			const m = /^\s*(?:(new\s+\w+\s*(?:<[^>]*>)?\s*\(.*\)|\w+)\s*\.\s*)?(\w+)\s*\(([^;{}]*)\)\s*;\s*$/.exec(l);
			if (m && !/^\s*(?:return|throw|else)\b/.test(l)) put(m[1] ? raw[i]!.trim().slice(0, m[1].length) : "", m[2]!, raw[i]!.slice(l.lastIndexOf(m[2]!) + m[2]!.length, raw[i]!.lastIndexOf(")")).replace(/^\s*\(/, ""), false, raw[i]!.trim());
			// Handed on: `capture(() -> reader.read())`, `capture(reader::read)`.
			const handed = /\b(\w+)\s*\(\s*(?:\(\s*\)\s*->\s*(?:(new\s+\w+\s*\([^{};]*\)|\w+)\s*\.\s*)?(\w+)\s*\(\s*\)|(\w+)\s*::\s*(\w+))\s*\)/.exec(l);
			const by = handed && runner(handed[1]!);
			if (handed && by) put(handed[2] ?? handed[4] ?? "", handed[3] ?? handed[5]!, "", by.catches, raw[i]!.trim());
			for (let k = 0; k < l.length; k++) {
				if (l[k] === "{") {
					const before = l.slice(0, k);
					const lambda = /\b(\w+)\s*\(\s*\(\s*\)\s*->\s*$/.exec(before);
					const runs = lambda ? runner(lambda[1]!) : undefined;
					open.push(runs || /(?:^|[}\s])(?:try(?:\s*\(.*\))?|finally)\s*$/.test(before) ? "" : String(i * 1000 + k));
					catching.push(!!runs?.catches);
				} else if (l[k] === "}") { open.pop(); catching.pop(); }
			}
		});
		return calls.flatMap((c, i) => {
			if (calls.slice(0, i).some((x) => x.key === c.key && x.in === c.in)) return [];
			// Two calls in different branches never both run.
			const again = calls.slice(i + 1).filter((x) => x.key === c.key && x.in === c.in && (x.blocks.startsWith(c.blocks) || c.blocks.startsWith(x.blocks)));
			const from = again.length ? prints(c.name) : undefined;
			if (!from) return [];
			// Printed before the output is caught: those rows go straight out, whatever is done with the caught ones.
			const caught = again.length === 1 ? code.slice(c.line, again[0]!.line - 1).findIndex((l) => /\bSystem\.setOut\s*\(\s*new\b/.test(l)) : -1;
			const before = caught >= 0 && !code.slice(0, c.line - 1).some((l, n) => n + 1 >= c.in && /\bSystem\.setOut\s*\(/.test(l));
			// One of the two is run by a method that catches what is printed: the other's rows are the ones too many.
			const loose = again.length === 1 && c.caught !== again[0]!.caught ? (c.caught ? again[0]! : c) : undefined;
			const texts = [c, ...again].map((x) => x.text);
			return [{ path: file.path, text: c.text, ...(new Set(texts).size > 1 ? { texts } : {}), lines: [c.line, ...again.map((x) => x.line)], method: c.name, prints: from,
				...(before ? { drop: { line: c.line, why: `it runs before line ${c.line + caught + 1} starts to catch what is printed, so its rows go straight out` } } : loose ? { drop: { line: loose.line, why: `nothing catches what it prints, so its rows go straight out; the output of the call on line ${[c, ...again].find((x) => x !== loose)!.line} is caught` } } : {}) }];
		});
	});
}
