/**
 * Which tests start the program as a process and assert its exact exit code (vscode-free). A request can name an exit
 * code no input of the project produces ("2 if none did"); a passing test that makes such an input itself then shows it.
 * Only what is plain in the text counts: a test that calls a method of the program, compares printed text, or is switched
 * off says nothing about how the process ends.
 */
import { methodsOf, stripComments } from "./javaSource";

const STARTS = /\bnew\s+ProcessBuilder\b|\bgetRuntime\(\)\s*\.\s*exec\s*\(/;
const EXIT_CALL = /\.\s*(?:waitFor|exitValue)\s*\(\s*\)$/;
const EXIT_NAME = /exit|status|^rc$/i;

/** The arguments of a call, given the text just past its opening parenthesis. */
export function argsAt(text: string, from: number): { args: string[]; end: number } {
	const args: string[] = [];
	let depth = 0;
	let start = from;
	let i = from;
	for (; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === '"' || ch === "'") {
			for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === "\\") i++;
		} else if ("([{".includes(ch)) depth++;
		else if (")]}".includes(ch)) {
			if (depth-- === 0) break;
		} else if (ch === "," && depth === 0) {
			args.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	args.push(text.slice(start, i).trim());
	return { args, end: i + 1 };
}

const literalCode = (s: string): number | undefined => {
	const m = /^"?(\d{1,3})"?$/.exec(s);
	return m ? Number(m[1]) : undefined;
};

/** Each such test with the code it asserts and the words that say what it is about: its name and that assertion's message. */
export function exitTests(source: string, program: string): { name: string; code: number; about: string }[] {
	const code = stripComments(source);
	if (/@(?:Disabled|Ignore)\b[^;{}]*\bclass\b/.test(code)) return [];
	const methods = methodsOf(code);
	let outside = code.replace(/^\s*(?:import|package)\s[^;]*;/gm, "");
	// The command may be put together in a set-up method. The tests themselves only show their own.
	for (const m of methods) if (m.test) outside = outside.replace(m.body, "");
	const reach = (body: string): string => {
		const seen = new Set<string>();
		const texts = [body];
		for (let i = 0; i < texts.length; i++) for (const m of methods) {
			if (m.test || seen.has(m.name) || !new RegExp(`(?<![.\\w])(?:this\\.)?${m.name}\\s*\\(`).test(texts[i]!)) continue;
			seen.add(m.name);
			texts.push(m.body);
		}
		return texts.join("\n");
	};
	const out: { name: string; code: number; about: string }[] = [];
	for (const t of methods) {
		if (!t.test || t.skipped || /\bassum(?:e|ing)\w*\s*\(/.test(t.body)) continue;
		const all = reach(t.body);
		if (!STARTS.test(all) || !new RegExp(`\\b${program}\\b`).test(`${all}\n${outside}`)) continue;
		const isExit = (expr: string): boolean => {
			if (EXIT_CALL.test(expr)) return true;
			const last = /(\w+)\s*(?:\(\s*\))?$/.exec(expr)?.[1];
			if (!last || !/^[\w.]+(?:\(\s*\))?$/.test(expr)) return false;
			// A value the test sets itself is not the program's.
			if (new RegExp(`(?<![.\\w])${last}\\s*=\\s*"?\\d+"?\\s*;`).test(t.body)) return false;
			return EXIT_NAME.test(last) || new RegExp(`(?<![.\\w])${last}\\s*=\\s*[^;]*\\.\\s*(?:waitFor|exitValue)\\s*\\(\\s*\\)\\s*;`).test(t.body);
		};
		const codes = new Map<number, string>();
		const add = (n: number, args: readonly string[]) => codes.set(n, `${codes.get(n) ?? ""} ${args.flatMap((a) => [...a.matchAll(/"((?:\\.|[^"\\\n])*)"/g)].map((s) => s[1]!)).join(" ")}`);
		for (const m of t.body.matchAll(/\bassert(Equals|True|That)\s*\(/g)) {
			const { args, end } = argsAt(t.body, m.index + m[0].length);
			if (m[1] === "Equals") {
				const n = args.map(literalCode).find((x) => x !== undefined);
				if (n !== undefined && args.some(isExit)) add(n, args);
			} else if (m[1] === "True") {
				for (const a of args) {
					const eq = /^(.+?)\s*==\s*(.+)$/s.exec(a);
					const [l, r] = [eq?.[1]?.trim() ?? "", eq?.[2]?.trim() ?? ""];
					const n = literalCode(r) ?? literalCode(l);
					if (eq && n !== undefined && (isExit(l) || isExit(r))) add(n, args);
				}
			} else {
				const n = /^\s*\.\s*isEqualTo\s*\(\s*(\d{1,3})\s*\)/.exec(t.body.slice(end))?.[1];
				if (n !== undefined && isExit(args[0]!)) add(Number(n), []);
			}
		}
		for (const [n, said] of codes) out.push({ name: t.name, code: n, about: `${t.name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ")}${said}` });
	}
	// `java` itself ends with 1 when it cannot find the class: beside a test of a successful run, 1 is the program's.
	return out.filter((t) => t.code !== 1 || out.some((o) => o.code === 0));
}

/** How each test runs the program: the statement that starts it, or calls a helper that does, its line in the source, and
 *  every `--option` in the test and the helpers it goes through. */
export function programCalls(source: string, program: string): { name: string; line: number; call: string; options: string[] }[] {
	const methods = methodsOf(stripComments(source));
	const runs = new RegExp(`${STARTS.source}|\\b${program}\\s*\\.\\s*main\\s*\\(`);
	const helpers = methods.filter((m) => !m.test);
	const calls = (text: string, name: string) => new RegExp(`(?<![.\\w])(?:this\\.)?${name}\\s*\\(`).test(text);
	const starting = new Set(helpers.filter((m) => runs.test(m.body)).map((m) => m.name));
	for (let grew = true; grew;) {
		grew = false;
		for (const m of helpers) if (!starting.has(m.name) && [...starting].some((n) => calls(m.body, n))) grew = !!starting.add(m.name);
	}
	return methods.filter((m) => m.test).flatMap((t) => {
		const call = t.body.split(/(?<=;)/).map((x) => x.trim()).find((x) => runs.test(x) || [...starting].some((n) => calls(x, n)));
		if (!call) return [];
		const text = [t.body, ...helpers.filter((m) => starting.has(m.name) && calls(t.body, m.name)).map((m) => m.body)].join("\n");
		// The line in the source as it is: comments may have been cut from what was read here.
		const first = call.split("\n")[0]!.trim();
		const lines = source.split("\n");
		const from = lines.findIndex((l) => new RegExp(`\\b${t.name}\\s*\\(`).test(l));
		const at = lines.findIndex((l, i) => i >= from && l.includes(first));
		return from < 0 || at < 0 ? [] : [{ name: t.name, line: at + 1, call: call.replace(/\s+/g, " "), options: [...new Set([...text.matchAll(/"--([\w-]+)/g)].map((m) => `--${m[1]}`))] }];
	});
}

/** The exit codes a source names. `open`: it also exits with a value this text does not show. */
export function exitCodesIn(source: string): { codes: number[]; open: boolean } {
	const text = stripComments(source);
	const codes = new Set<number>();
	let open = false;
	for (const m of text.matchAll(/\b(?:System\s*\.\s*exit|\.\s*halt)\s*\(/g)) {
		const arg = argsAt(text, m.index + m[0].length).args[0] ?? "";
		const one = /^(-?\d+)$/.exec(arg);
		// `ok ? 0 : 2`: both; anything else is worked out somewhere.
		const either = /\?\s*(-?\d+)\s*:\s*(-?\d+)$/.exec(arg);
		if (one) codes.add(Number(one[1]));
		else if (either) { codes.add(Number(either[1])); codes.add(Number(either[2])); }
		else open = true;
	}
	return { codes: [...codes], open };
}
