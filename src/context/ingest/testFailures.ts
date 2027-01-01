/**
 * The failing tests of one run, each with its whole message, and what message and assertion say together (vscode-free).
 * The runner prints a message over several lines when it holds the program's output, and the digest kept the first: the
 * summary line that was counted as a fourth row, and the row printed under another name, were both in the request and in
 * neither message to the model (nemotron adv-focus-r36: three tests, 18 turns, about 347k counted tokens).
 */
import type { TestAssertion } from "../../languages/types";

export interface FailedTest {
	cls: string;
	name: string;
	line: number;
	/** The message without the closing "==> expected: … but was: …". */
	message: string[];
	expected?: string;
	was?: string;
	/** An exception ended it, not an assertion. */
	threw?: boolean;
}

export function failedTests(output: string): FailedTest[] {
	const lines = output.split("\n");
	const out = new Map<string, FailedTest>();
	for (let i = 0; i < lines.length; i++) {
		// `rows.test` is a file's name: a JavaScript test has no class.
		const m = /^\[ERROR\]\s{2,}(?:([\w$-]+(?:\.[\w$-]+)*\.(?:test|spec))|(?:[\w$]+\.)*([\w$]+))\.([\w$]+):(\d+)(->\S+)?\s*(.*)$/.exec(lines[i]!);
		if (!m) continue;
		const cls = (m[1] ?? m[2])!;
		// A name that is a sentence stands in front of the message, whole.
		const body = [m[6]!.replace(/^"[^"]*":\s*/, "")];
		while (i + 1 < lines.length && !/^\[(?:ERROR|INFO|WARNING)\]/.test(lines[i + 1]!)) body.push(lines[++i]!);
		const text = body.join("\n");
		const end = /\s*(?:==>\s*)?expected: <([\s\S]*?)> but was: <([\s\S]*?)>\s*$/.exec(text);
		const message = (end ? text.slice(0, end.index) : text).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
		out.set(`${cls}.${m[3]}`, { cls, name: m[3]!, line: Number(m[4]), message, ...(end ? { expected: end[1]!, was: end[2]! } : {}), ...(m[5] || /^»/.test(body[0]!) ? { threw: true } : {}) });
	}
	return [...out.values()];
}

/** The same failure: its test and its message, without what differs from run to run (paths, numbers). */
export const failureKey = (f: FailedTest): string => `${f.cls}.${f.name}|${f.expected ?? ""}|${f.was ?? ""}`.replace(/\/\S*\//g, "/").replace(/\d{4,}/g, "#");

/** What the program printed, as the message holds it. Empty when the message holds no output. */
export function printedIn(f: FailedTest, said: string | undefined): string[] {
	if (!f.message.length) return [];
	// The assertion's own words end where the output starts; without them only a message of several lines is output.
	if (said !== undefined && f.message[0]!.startsWith(said.trimEnd())) return /[=:]\s*$/.test(said) || f.message.length > 1 ? [f.message[0]!.slice(said.trimEnd().length).trim(), ...f.message.slice(1)].filter(Boolean) : [];
	return f.message.length > 1 ? f.message.slice(1) : [];
}

/** The printed line most like the text looked for, by the words they share. */
export function likeliest(text: string, printed: readonly string[]): string | undefined {
	const words = (s: string) => new Set(s.toLowerCase().split(/[^\w.]+/).filter((w) => w.length > 1));
	const want = words(text);
	if (!want.size) return undefined;
	const score = (l: string) => { const has = words(l); return [...want].filter((w) => has.has(w)).length / want.size; };
	const best = [...printed].map((l) => ({ l, s: score(l) })).sort((a, b) => b.s - a.s)[0];
	return best && best.s >= 0.5 ? best.l : undefined;
}

/** Two texts of several lines: where they part, and both whole. The digest holds the first line of the first one only
 *  (nemotron tiers-r9-java-billing-2: "expected: <Invoices of 2024-03", and the line that differed stood nowhere in Next). */
function wholeTexts(f: FailedTest): string | undefined {
	if (!f.expected?.trimEnd().includes("\n") && !f.was?.trimEnd().includes("\n")) return undefined;
	const [want, got] = [(f.expected ?? "").split("\n"), (f.was ?? "").split("\n")];
	const at = want.findIndex((l, i) => l !== got[i]);
	const i = at < 0 ? want.length : at;
	const line = (l: string | undefined) => (l === undefined ? "no such line" : l === "" ? "an empty line" : `\`${l.slice(0, 240)}\``);
	const all = (ls: readonly string[]) => (ls.length > 1 && ls.at(-1) === "" ? ls.slice(0, -1) : ls).slice(0, 30).map((l, n) => `    ${n + 1}. ${l.slice(0, 200)}`).join("\n") + (ls.length > 31 ? `\n    … ${ls.length - 30} more lines` : "");
	return `line ${f.line} compares whole texts, and they part at line ${i + 1}: expected ${line(want[i])}, but the code gave ${line(got[i])}.\n  Expected:\n${all(want)}\n  Given by the code:\n${all(got)}`;
}

/** What is wrong, where message and assertion show it for certain. `asks` names the requirement a printed line comes from;
 *  `right`: the program's own checks pass, so the test is what to correct. */
export function failureFinding(f: FailedTest, a: TestAssertion | undefined, o: { right: boolean; asks(line: string): string | undefined; /** The stream the assertion looks at, recorded by the harness: used when the message holds no output. */ recorded?: { stream: string; lines: readonly string[] } }): string | undefined {
	if (f.threw) return undefined;
	const texts = wholeTexts(f);
	if (texts) return texts;
	if (!a) return undefined;
	const said = printedIn(f, a.said);
	const own = !said.length && o.recorded;
	const printed = own ? [...own.lines] : said;
	const fix = o.right ? " The program's own checks pass: correct the test." : "";
	const q = (s: string) => `\`${s.slice(0, 240).replace(/\n/g, "\\n")}\``;
	if (a.count !== undefined && f.was && /^\d+$/.test(f.was)) {
		if (!printed.length || printed.length !== Number(f.was)) return undefined;
		const asked = printed.flatMap((l) => { const id = o.asks(l); return id ? [`${q(l)} is not a row: it is the line ${id} asks for`] : []; });
		return `line ${f.line} expects ${a.count} lines and counted ${f.was}:\n${printed.map((l, i) => `    ${i + 1}. ${l.slice(0, 200)}`).join("\n")}${asked.length ? `\n  ${asked.join("; ")}.${asked.length === Number(f.was) - a.count ? " Count the rows without it." : ""}` : ""}${fix}`;
	}
	if (a.text === undefined || (!a.shown && !own)) return undefined;
	if (own && !printed.length && !a.not) return `line ${f.line} looks for ${q(a.text)}, and the program printed nothing on ${own.stream}.`;
	if (!printed.length) return undefined;
	const holds = printed.find((l) => l.includes(a.text!));
	if (a.not) {
		if (!holds) return undefined;
		// Found only inside a longer word: `eta` in `theta` (nemotron adv-focus-r37). What it is looked for by is wrong.
		const word = a.text.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const longer = /^\w+$/.test(a.text.trim()) && !printed.some((l) => new RegExp(`(?<!\\w)${word}(?!\\w)`).test(l)) ? new RegExp(`\\w*${word}\\w*`).exec(holds)?.[0] : undefined;
		return longer ? `line ${f.line} wants ${q(a.text)} not to be printed, and finds it inside the word ${q(longer)}: ${q(holds)}. ${q(a.text)} itself is not printed, so the test is wrong here: look for text only that row has.` : `line ${f.line} wants ${q(a.text)} not to be printed, and the output has ${q(holds)}.`;
	}
	if (holds || printed.join("\n").includes(a.text)) return undefined;
	const near = likeliest(a.text, printed);
	if (!near && printed.some((l) => /\[truncated\]|^\.\.\.|\[× /.test(l))) return undefined;
	return near ? `line ${f.line} looks for ${q(a.text)}, which is not printed. The output has ${q(near)}.${fix}` : `line ${f.line} looks for ${q(a.text)}. The output has nothing like it, only: ${printed.slice(0, 6).map(q).join(", ")}${printed.length > 6 ? `, and ${printed.length - 6} more lines` : ""}.`;
}
