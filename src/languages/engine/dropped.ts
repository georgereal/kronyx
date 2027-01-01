/**
 * What the code did before a rework and no longer does anywhere (vscode-free). Three models rewrote the same reader, each with
 * its tests green, and each lost something nobody had asked to lose: a message, the rows it skipped, the sheet it read, the
 * value a number has under its format (excel-solar-r8, excel-qwen-kimi-r1). Asked to "go through it part by part", none saw
 * it: the old code was no longer in front of them. So the lines are named.
 *
 * It says only that a line has no counterpart, never that this is wrong: a rework replaces code on purpose.
 */
import { withoutText } from "./hidden";

export interface Dropped { line: number; text: string; what: "message" | "condition" | "call" }

const LEAVES = /\b(?:continue|break|return|throw|raise)\b/;
const IF = /(?<![\w$])(?:if|elif|unless|while)(?![\w$])\s*\(?(.*)$/;
/** Words of the languages, and calls that say nothing about what a program does. */
const COMMON = new Set("if for while switch catch return super this new print println printf format len str int float list dict set range isinstance repr log debug info append add push get put size length toString valueOf equals hashCode close open require import function def lambda not and or in is assert sizeof typeof await async with except elif sorted enumerate zip map filter join split trim strip".split(" "));
const words = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const tight = (s: string) => s.replace(/\s+/g, "");

/** The texts a line holds that read like something said to a person. */
function messages(raw: string): string[] {
	return [...raw.matchAll(/"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\\n])*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "").filter((t) => /[A-Za-z]{2,}[ ,:]+[A-Za-z]{2,}[ ,:]+[A-Za-z]{2,}/.test(t));
}

/** One test of a condition has a counterpart: the same text, or the same comparison on a value named alike. */
function stands(test: string, code: string, shared: ReadonlySet<string>): boolean {
	const t = tight(test);
	if (!t || tight(code).includes(t)) return true;
	const m = /^!?\(*([\w$.]+?)(?:\.([\w$]+)\(\))?\)*\s*(===?|!==?|<=?|>=?|is not|is)?\s*([\w$.-]+)?\)*$/.exec(test.trim());
	// A test of another shape: whether it has a counterpart is not told from its text.
	if (!m || (!m[2] && !m[3])) return true;
	// The word that all of them end in (urlCell, nameCell, sizeCell) tells none of them from another.
	const own = words(m[1]!.split(".").pop()!).filter((w) => !shared.has(w));
	const like = m[2] ? new RegExp(`([\\w$]+)(?:\\(\\))?\\s*\\.\\s*${esc(m[2])}\\s*\\(`, "g")
		: new RegExp(`([\\w$]+)\\)*\\s*(?:===?|!==?|is not|is)\\s*${esc(m[4] ?? "")}(?![\\w$])`, "g");
	if (m[3] && /[<>]/.test(m[3])) return true;
	return [...code.matchAll(like)].some((x) => words(x[1]!).some((w) => own.includes(w)));
}

/** Pure: lines of `before` whose message, condition or call is nowhere in `now` (the files as they are, tests left out). */
export function dropped(before: string, now: readonly string[]): Dropped[] {
	const raw = before.split("\n");
	const code = withoutText(before).split("\n");
	const text = now.join("\n");
	const left = withoutText(text);
	const declared = new Set([...withoutText(before).matchAll(/(?:^|\n)[^\n=;]*?(?<![\w$.])([A-Za-z_$][\w$]*)\s*\([^()\n]*\)\s*(?:throws [\w$., ]+)?(?:->\s*[^:\n]+)?[{:]/g)].map((m) => m[1]!));
	const called = new Set([...left.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]!));
	const out: Dropped[] = [];
	/** Calls that were said: where the same one stands again, it is the same question. */
	const asked = new Set<string>();
	code.forEach((l, i) => {
		if (!l.trim() || /^\s*(?:import|package|from|export \*)\b/.test(l)) return;
		const say = (what: Dropped["what"]) => out.push({ line: i + 1, text: raw[i]!.trim().replace(/\s+/g, " "), what });
		if (messages(raw[i]!).some((m) => !text.includes(m))) return void say("message");
		const cond = IF.exec(l);
		if (cond) {
			// What leaves on the same line, or as the one statement below it.
			const body = code.slice(i + 1).find((x) => x.trim() && x.trim() !== "{") ?? "";
			const own = cond[1]!.replace(/\)?\s*(?:\{|:)?\s*$/, "");
			if (LEAVES.test(l) || LEAVES.test(body)) {
				const tests = own.replace(new RegExp(`\\)?\\s*${LEAVES.source}.*$`), "").split(/\|\||&&|\bor\b|\band\b/);
				const named = tests.map((t) => words(/[\w$.]+/.exec(t.trim().replace(/^[!(]+/, ""))?.[0].split(".").filter((x, _i, all) => all.length === 1 || !/^(?:is|has|get)[A-Z]/.test(x)).pop() ?? ""));
				const shared = new Set(named.length > 1 ? named[0]!.filter((w) => named.every((n) => n.length > 1 && n.includes(w))) : []);
				if (tests.some((t) => !stands(t, left, shared))) return void say("condition");
			}
		}
		const calls = [...l.matchAll(/(?:\.|(?<![\w$.]))([A-Za-z_$][\w$]*)\s*\(/g)].filter((m) => !/\b(?:new|def|function|class|fn|func)\s+$/.test(l.slice(0, m.index))).map((m) => m[1]!);
		const gone = calls.filter((c) => !COMMON.has(c) && !declared.has(c) && !called.has(c) && !/^[A-Z]/.test(c) && !asked.has(c));
		for (const c of gone) asked.add(c);
		if (gone.length) say("call");
	});
	return out;
}

/** Fewer lines than this are an edit, not a rework: the model has just seen them. */
const A_REWORK = 3;
const SHOWN = 8;
export const DROPPED = "has no counterpart in yours";

/** What to show of it: messages and conditions first, then the calls, in the order of the code. */
export function droppedNote(files: ReadonlyArray<{ path: string; before: string }>, now: readonly string[], told: ReadonlySet<string> = new Set()): { text: string; keys: string[] } | undefined {
	const found = files.flatMap((f) => dropped(f.before, now).map((d) => ({ ...d, path: f.path, key: `${f.path}\n${d.text}` })));
	if (found.length < A_REWORK) return undefined;
	const open = found.filter((d, i) => !told.has(d.key) && found.findIndex((x) => x.key === d.key) === i);
	const first = [...open.filter((d) => d.what !== "call"), ...open.filter((d) => d.what === "call")].slice(0, SHOWN).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
	if (!first.length) return undefined;
	const several = new Set(first.map((d) => d.path)).size > 1;
	return {
		keys: first.map((d) => d.key),
		text: `This is in the code as it was before your edits and ${DROPPED}${several ? "" : ` (${first[0]!.path.split("/").pop()}, its lines then)`}:\n${first.map((d) => `- ${several ? `${d.path.split("/").pop()} ` : ""}line ${d.line}: \`${d.text.slice(0, 200)}\``).join("\n")}${open.length > first.length ? `\n- and ${open.length - first.length} more lines` : ""}`,
	};
}
