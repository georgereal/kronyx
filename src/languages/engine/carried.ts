/**
 * Values that stay from one record to the next (vscode-free, pure, in any language). A class that is called back for each
 * part of a record (a cell, an element, a token) keeps the parts in fields and uses them when the record ends. A part that
 * is missing gets no call, so its field still holds what the record before had. qwen excel-qwen-kimi-r1: a row without a
 * name was printed with the name of the row above; the library's note on missing cells was in every request, far from the code.
 *
 * Said only for this shape: the class extends or implements something, two or more fields each get their value in a branch of
 * one and the same method, another method reads them, and no line sets them back.
 */
import { blanked, declarations, type Declares } from "./doubles";

export interface Carried { type: string; fields: Array<{ name: string; set: number }>; setIn: string; readIn: string; read: number }

const EMPTY = /^(?:""|''|``|null|None|undefined|0|0\.0|0L|-1|false|False|\[\]|\{\}|new [\w.]+(?:<[^>]*>)?\(\))$/;
const esc = (s: string) => s.replace(/[$]/g, "\\$&");

export function carried(text: string, how: Declares): Carried[] {
	const src = text.replace(/\r\n/g, "\n");
	const raw = src.split("\n");
	const code = blanked(src, !!how.indented, " ", true).split("\n");
	const all = declarations(src, how);
	const out: Carried[] = [];
	for (const t of all.filter((d) => d.type)) {
		const head = code.slice(t.line - 1, t.line + 2).join(" ").split(how.indented ? ":" : "{")[0]!;
		if (!(how.indented ? /\(\s*[\w.]+/.test(head) && !/\(\s*object\s*\)/.test(head) : /\b(?:extends|implements)\b/.test(head))) continue;
		const inner = all.filter((d) => d !== t && d.line > t.line && d.at.to <= t.at.to);
		const methods = inner.filter((d) => !d.type && !inner.some((o) => o !== d && o.line < d.line && o.at.to >= d.at.to));
		const maker = (n: string) => n === t.name || n === "constructor" || n === "__init__";
		const methodAt = (line: number) => methods.find((m) => m.line <= line && m.at.to >= line);
		// How deep a line stands in its method: 1 is the method's own body.
		const depthIn = (m: { line: number }, line: number): number => {
			if (how.indented) { const d = (i: number) => /^[ \t]*/.exec(code[i - 1]!)![0].length; let first = m.line + 1; while (first < line && !code[first - 1]!.trim()) first++; return d(line) > d(first) ? 2 : 1; }
			let d = 0;
			for (let i = m.line; i < line; i++) for (const c of code[i - 1]!) if (c === "{") d++; else if (c === "}") d--;
			// `if (…) x = y;` on one line, or its body on the next.
			const own = code[line - 1]!, above = code[line - 2] ?? "";
			return d > 1 || /^\s*(?:\}\s*)?(?:else\b|if\s*\()/.test(own) || /^\s*(?:\}\s*)?(?:else|(?:else\s+)?if\s*\(.*\))\s*$/.test(above) || /^\s*case\b/.test(own) ? 2 : 1;
		};
		const self = how.indented ? "self\\." : how.overloads ? "(?:this\\.)?" : "this\\.";
		const names = new Set<string>();
		for (let i = t.line; i < t.at.to; i++) {
			const l = code[i]!;
			const m = methodAt(i + 1);
			if (inner.some((d) => d.type && d.line <= i + 1 && d.at.to >= i + 1)) continue;
			const f = m ? (maker(m.name) ? new RegExp(`^\\s*${how.indented ? "self" : "this"}\\.(#?[\\w$]+)\\s*(?::[^=]+)?=(?!=)`).exec(l)?.[1] : undefined)
				: (how.overloads ? /^\s*(?:(?:private|protected|public|volatile|transient)\s+)*(?!(?:static|final|return)\b)[\w$<>[\],.?]+(?:<.*>)?\s+([\w$]+)\s*(?:=|;)/ : /^\s*(?:(?:private|protected|public|declare)\s+)*(#?[\w$]+)[?!]?\s*(?::[^=;]+)?(?:=(?!=)|;)/).exec(l)?.[1];
			if (f) names.add(f);
		}
		const found: Array<{ name: string; set: number[]; setIn: string; readIn: string; read: number }> = [];
		for (const name of names) {
			const at = new RegExp(`(?<![\\w$.#])${self}${esc(name)}(?![\\w$])`, "g");
			const sets: number[] = [], reads: number[] = [];
			let other = false;
			for (let i = t.line; i < t.at.to; i++) {
				const m = methodAt(i + 1);
				if (!m || maker(m.name)) continue;
				// A parameter or a local of that name is something else.
				if (how.overloads && new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`).test(m.params ?? "")) continue;
				for (const u of code[i]!.matchAll(at)) {
					const rest = code[i]!.slice(u.index + u[0].length);
					const value = /^\s*=(?!=|>)\s*(.*)$/.exec(raw[i]!.slice(u.index + u[0].length));
					if (/^\s*(?:\+\+|--|[-+*/|&]=|\.(?:clear|setLength|length\s*=))/.test(rest)) other = true;
					else if (/^\s*=(?![=>])/.test(rest)) {
						if (EMPTY.test((value?.[1] ?? "").replace(/;.*$/, "").trim()) || depthIn(m, i + 1) < 2) other = true;
						else sets.push(i + 1);
					} else reads.push(i + 1);
				}
			}
			const where = new Set(sets.map((l) => methodAt(l)!));
			if (other || where.size !== 1 || !reads.length) continue;
			const setIn = [...where][0]!;
			if (reads.some((l) => methodAt(l) === setIn)) continue;
			found.push({ name, set: sets, setIn: setIn.name, readIn: methodAt(reads[0]!)!.name, read: reads[0]! });
		}
		for (const setIn of new Set(found.map((f) => f.setIn))) {
			const fs = found.filter((f) => f.setIn === setIn);
			// Each in a branch of its own: parts of one record. Set together, they are one value.
			const apart = fs.filter((f) => !fs.some((g) => g !== f && g.set.some((a) => f.set.some((b) => Math.abs(a - b) === 1))));
			if (apart.length >= 2) out.push({ type: t.name, setIn, readIn: apart[0]!.readIn, read: Math.min(...apart.map((f) => f.read)), fields: apart.map((f) => ({ name: f.name, set: f.set[0]! })) });
		}
	}
	return out;
}

/** What the code does, and when it shows. */
export const sayCarried = (path: string, found: readonly Carried[]): string => found.map((c) => {
	const names = c.fields.map((f) => `\`${f.name}\` (line ${f.set})`);
	return `In ${path.split("/").pop()}, \`${c.setIn}\` sets ${names.slice(0, -1).join(", ")} and ${names.at(-1)}, each only when its own part comes, and \`${c.readIn}\` uses them (line ${c.read}). Nothing sets them back in between, so when a part is missing, the value of the one before is used.`;
}).join("\n");
