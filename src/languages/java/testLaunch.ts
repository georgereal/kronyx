/**
 * How a test starts the program as a process of its own, read from the test's text (vscode-free): what follows the class
 * path, whether the program is named at all, the arguments a test hands on, and the texts it looks for.
 *
 * nemotron adv-focus-r33 T24-T40: the helper built `java -cp <class path> repos.csv`, so Java took `repos.csv` for the
 * program. Seven tests saw empty output, the error stayed inside the tests, and about 545,000 tokens went by on
 * "expected: <true> but was: <false>". What cannot be read for certain is left out: nothing is guessed here.
 */
import type { TestLaunch } from "../types";
import { methodsOf, stripComments } from "./javaSource";
import { argsAt } from "./testExits";

const LAUNCH = /\bnew\s+ProcessBuilder\b|\bgetRuntime\(\)\s*\.\s*exec\s*\(/;
const CLASS_PATH = /"(?:-cp|-classpath|--class-path)"/;
const LIST = /^(?:new\s+(?:java\.util\.)?ArrayList\s*(?:<[^>]*>)?\s*\(\s*)?(?:(?:java\.util\.)?(?:List\.of|Arrays\.asList))\s*\(([\s\S]*?)\)\s*\)?$/;
const ARRAY = /^new\s+String\s*\[\s*\]\s*\{([\s\S]*)\}$/;

type Token = { literal: string } | { param: string; rest: boolean } | { code: string };

const unescape = (s: string): string => s.replace(/\\(["'\\])/g, "$1").replace(/\\t/g, "\t").replace(/\\n/g, "\n");
const literalOf = (s: string): string | undefined => {
	const m = /^"((?:\\.|[^"\\\n])*)"$/.exec(s.trim());
	return m ? unescape(m[1]!) : undefined;
};

/** The offset just past the bracket that encloses `at`, skipping text literals. */
function openedAt(text: string, at: number): number {
	const stack: number[] = [];
	for (let i = 0; i < at; i++) {
		const ch = text[i]!;
		if (ch === '"' || ch === "'") {
			for (i++; i < at && text[i] !== ch; i++) if (text[i] === "\\") i++;
		} else if ("([{".includes(ch)) stack.push(i);
		else if (")]}".includes(ch)) stack.pop();
	}
	return (stack.pop() ?? -1) + 1;
}

interface Param { name: string; many: boolean }

function paramsOf(code: string, method: string): Param[] {
	const m = new RegExp(`\\b${method}\\s*\\(([^)]*)\\)\\s*(?:throws\\s+[\\w.,\\s]+)?\\{`).exec(code);
	return (m?.[1] ?? "").split(/,(?![^<]*>)/).map((p) => p.trim()).filter(Boolean).map((p) => ({ name: /(\w+)$/.exec(p)?.[1] ?? "", many: /\.\.\.|\[\s*\]|\b(?:List|Collection)\s*</.test(p) }));
}

/** The words of the command a method builds, in order, from the one that names the class path on. */
function commandOf(body: string, params: readonly Param[]): { tokens: Token[]; list?: string; path: string } | undefined {
	const at = CLASS_PATH.exec(body);
	if (!at) return undefined;
	const token = (raw: string): Token => {
		const literal = literalOf(raw);
		if (literal !== undefined) return { literal };
		const p = params.find((x) => x.name === raw.trim() || new RegExp(`^(?:(?:java\\.util\\.)?(?:Arrays\\.asList|List\\.of))\\s*\\(\\s*${x.name}\\s*\\)$`).test(raw.trim()));
		return p ? { param: p.name, rest: p.many } : { code: raw.trim() };
	};
	const open = openedAt(body, at.index);
	const { args, end } = argsAt(body, open);
	const before = body.slice(0, open);
	const added = /(\w+)\s*\.\s*add\s*\(\s*$/.exec(before)?.[1];
	const inline = args.slice(args.findIndex((a) => CLASS_PATH.test(a)) + 1);
	// `pb = new ProcessBuilder("java", …)`: the builder holds the words itself.
	const direct = /(\w+)\s*=\s*new\s+ProcessBuilder\s*\(\s*$/.exec(before)?.[1];
	const list = added ?? direct ?? /(\w+)\s*=\s*(?:new\s+[\w.]+\s*(?:<[^>]*>)?\s*(?:\(\s*|\[\s*\]\s*))?(?:[\w.]+\s*)?[({]\s*$/.exec(before)?.[1];
	const tokens = inline.map(token);
	let path = inline[0] ?? "";
	if (list) {
		// What is put into the same list after it, in the order of the text.
		const rest = body.slice(end);
		if (new RegExp(`\\b${list}\\s*\\.\\s*(?:remove|set|clear|addFirst)\\s*\\(|\\b${list}\\s*\\.\\s*add\\s*\\(\\s*\\d+\\s*,`).test(rest)) return undefined;
		// The process builder can hold the command too: `pb.command().add(…)`.
		const builders = [list, ...[...body.matchAll(new RegExp(`(\\w+)\\s*=\\s*new\\s+ProcessBuilder\\s*\\(\\s*${list}\\s*\\)`, "g"))].map((m) => m[1]!)].join("|");
		if (new RegExp(`\\b(?:${builders})\\s*\\.\\s*command\\s*\\((?!\\s*\\))`).test(rest)) return undefined;
		// The same list under another name: `List<String> cmd = pb.command(); cmd.addAll(…)` (nemotron adv-focus-r35: read as no
		// arguments at all, and the program was run without them).
		const lists = [list, ...[...rest.matchAll(new RegExp(`(\\w+)\\s*=\\s*(?:(?:${builders})\\s*\\.\\s*command\\s*\\(\\s*\\)|${list})\\s*;`, "g"))].map((m) => m[1]!)].join("|");
		// Another builder made from other words, or the variable given a new list: not followed.
		const again = new RegExp(`\\b(?:${lists})\\s*=(?!=)\\s*([^;]*);`, "g");
		if ([...rest.matchAll(again)].some((m) => !new RegExp(`^(?:new\\s+ProcessBuilder\\s*\\(\\s*(?:${lists})\\s*\\)|(?:${lists})|(?:${builders})\\s*\\.\\s*command\\s*\\(\\s*\\))$`).test(m[1]!.trim()))) return undefined;
		for (const m of rest.matchAll(new RegExp(`\\b(?:${lists}|(?:${builders})\\s*\\.\\s*command\\s*\\(\\s*\\))\\s*\\.\\s*add(All)?\\s*\\(|\\b(?:java\\.util\\.)?Collections\\s*\\.\\s*addAll\\s*\\(\\s*(?:${lists})\\s*,`, "g"))) {
			const more = argsAt(rest, m.index + m[0].length).args;
			for (const raw of more) {
				if (!path) path = raw.trim();
				// `for (String a : args) cmd.add(a);`
				const over = new RegExp(`for\\s*\\(\\s*(?:final\\s+)?\\w+\\s+${raw.trim().replace(/\W/g, "\\$&")}\\s*:\\s*(\\w+)\\s*\\)\\s*\\{?\\s*$`).exec(rest.slice(0, m.index))?.[1];
				const loop = over && params.find((p) => p.name === over && p.many);
				const all = m[1] ? LIST.exec(raw.trim())?.[1] : undefined;
				if (loop) tokens.push({ param: loop.name, rest: true });
				else if (all !== undefined && !params.some((p) => p.name === all.trim())) tokens.push(...argsAt(`${all})`, 0).args.filter(Boolean).map(token));
				else tokens.push(token(raw));
			}
		}
	}
	return tokens.length ? { tokens, ...(added ? { list: added } : {}), path } : undefined;
}

/** What one call hands to the parameters of the method it goes to. Undefined where a value is not written out. */
function handed(call: readonly string[], params: readonly Param[]): Map<string, string[] | undefined> {
	const out = new Map<string, string[] | undefined>();
	params.forEach((p, i) => {
		const last = i === params.length - 1;
		const raw = p.many && last ? call.slice(i).filter(Boolean) : call.slice(i, i + 1);
		const inner = p.many && raw.length === 1 ? (ARRAY.exec(raw[0]!.trim())?.[1] ?? LIST.exec(raw[0]!.trim())?.[1]) : undefined;
		const values = (inner === undefined ? raw : argsAt(`${inner})`, 0).args.filter(Boolean)).map(literalOf);
		out.set(p.name, values.some((v) => v === undefined) ? undefined : (values as string[]));
	});
	return out;
}

export function testLaunches(source: string, program: string): TestLaunch[] {
	const code = stripComments(source);
	const simple = program.split(".").pop()!;
	const methods = methodsOf(code);
	const own = code.replace(/^\s*(?:import|package)\s[^;]*;/gm, "");
	const named = new RegExp(`(?<!\\w)${simple}\\b`).test(own);
	const lines = source.split("\n");
	const starters = methods.filter((m) => LAUNCH.test(m.body) && CLASS_PATH.test(m.body));
	const lineOf = (text: string, method: string): number => {
		const from = Math.max(0, lines.findIndex((l) => new RegExp(`\\b${method}\\s*\\([^;]*$`).test(l)));
		return lines.findIndex((l, i) => i >= from && l.includes(text)) + 1;
	};
	const out: TestLaunch[] = [];
	// A helper that hands its arguments to the system as the whole command.
	const lone = methods.filter((m) => !m.test && !CLASS_PATH.test(m.body)).flatMap((m) => {
		const p = paramsOf(code, m.name).find((x) => x.many);
		const given = p && new RegExp(`\\bnew\\s+ProcessBuilder\\s*\\(\\s*(?:(?:java\\.util\\.)?(?:Arrays\\.asList|List\\.of)\\s*\\(\\s*)?${p.name}\\s*\\)`).exec(m.body);
		return p && given && !/"java"|java\.home/.test(m.body) ? [{ m, p, line: lineOf(given[0], m.name) }] : [];
	});
	for (const test of methods) {
		if (!test.test || test.skipped) continue;
		for (const h of lone) {
			const call = new RegExp(`(?<![.\\w])(?:this\\.)?${h.m.name}\\s*\\(`).exec(test.body);
			const first = call && handed(argsAt(test.body, call.index + call[0].length).args, [...paramsOf(code, h.m.name)]).get(h.p.name)?.[0];
			// A file or an option cannot be a command; another word may be.
			if (!first || !h.line || !/^--|\.[a-z]{2,4}$/.test(first)) continue;
			out.push({ test: test.name, noRuntime: { method: h.m.name, line: h.line, first, add: `\`List<String> command = new ArrayList<>(List.of("java", "-cp", System.getProperty("java.class.path"), "${program}")); command.addAll(Arrays.asList(${h.p.name}));\`, then \`new ProcessBuilder(command)\`` }, wants: [] });
			break;
		}
		const direct = starters.find((m) => m.name === test.name);
		const calls = starters.filter((m) => !m.test).flatMap((m) => [...test.body.matchAll(new RegExp(`(?<![.\\w])(?:this\\.)?${m.name}\\s*\\(`, "g"))].map((x) => ({ m, args: argsAt(test.body, x.index + x[0].length).args })));
		const starter = direct ?? calls[0]?.m;
		if (!starter) continue;
		const params = direct ? [] : paramsOf(code, starter.name);
		const command = commandOf(starter.body, params);
		if (!command) continue;
		const after = command.tokens.slice(1);
		const isProgram = (t: Token) => ("literal" in t ? t.literal === program || t.literal === simple : "code" in t && new RegExp(`(?<!\\w)${simple}\\s*\\.\\s*class\\b`).test(t.code));
		const at = after.findIndex(isProgram);
		const first = after.find((t) => !("literal" in t && t.literal.startsWith("-")));
		// Something else may stand for the program (`mainClass`, another class): then nothing is said.
		const nameless = at < 0 && !named && (!first || "param" in first || ("literal" in first && /[/\\]|\.[a-z]{2,4}$|^-/.test(first.literal) && !/\.[A-Z]\w*$/.test(first.literal)));
		if (at < 0 && !nameless) continue;
		const single = direct ? (test.body.match(/\bnew\s+ProcessBuilder\b|\.\s*exec\s*\(/g) ?? []).length === 1 : calls.length === 1;
		const given = direct ? new Map<string, string[] | undefined>() : handed(calls[0]!.args, params);
		const words = after.slice(nameless ? 0 : at + 1).map((t) => ("literal" in t ? [t.literal] : "param" in t ? given.get(t.param) : undefined));
		// Another folder or another input than the run would have: not the same run.
		// A parameter the helper uses and the command as read here does not hold went in by a way this does not follow.
		const followed = params.every((p) => !new RegExp(`\\b${p.name}\\b`).test(starter.body) || command.tokens.some((t) => "param" in t && t.param === p.name));
		const same = followed && !/\.\s*(?:directory|redirectInput|environment)\s*\(/.test(starter.body) && words.every((w) => w !== undefined);
		const cpLine = lineOf(command.path.split("\n")[0]!, starter.name);
		out.push({
			test: test.name,
			...(same ? { args: words.flat() as string[] } : {}),
			...(nameless && cpLine ? { nameless: { method: starter.name, line: cpLine, add: command.list ? `${command.list}.add("${program}");` : `"${program}"`, own: !!command.list } } : {}),
			wants: single ? [...test.body.matchAll(/\bassertTrue\s*\(\s*[\w.]+(?:\(\s*\))?\s*\.\s*contains\s*\(\s*"((?:\\.|[^"\\\n])*)"\s*\)/g)].map((m) => unescape(m[1]!)) : [],
		});
	}
	return out;
}
