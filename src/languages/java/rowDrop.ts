/**
 * Where a program drops the rows it read (nemotron adv-v10-plan-r29 T8–T25). The program captured the unchanged
 * reader's printed rows, read them line by line, and kept a row only when `parseFormattedSizeBack(line) >= 0` — on the
 * whole printed line, whose `github.com` dot made the number `.512.00`, so every row was dropped and nothing said so.
 * Next read "It printed nothing. Change the code so it does what r1 says" for 17 turns.
 *
 * `findRowDrop` reads the source for that shape: a loop over a split of captured text, a call of the file's own
 * method on the loop's line, and the `if` that decides whether `.add(` runs. `probeCommand` builds a command that
 * calls that method on the real printed rows; `parseProbe` reads its answers. Both are facts: what the code is, and
 * what the method returns. Nothing here rewrites the model's code.
 */
export { lostDecimals } from "./wholeNumberDivision";

import type { RowProbe } from "../../harness/core/contracts/events";

export type { RowProbe };

export interface RowDrop {
	path: string;
	/** Fully qualified class name of the file's top-level class. */
	className: string;
	loopLine: number;
	loopText: string;
	/** The loop variable and its aliases (`String outputLine = line;`). */
	rowVars: string[];
	method: string;
	declLine: number;
	callLine: number;
	callText: string;
	/** The variable the call's result is stored in, when it is. */
	resultVar?: string;
	gateLine: number;
	/** The condition as written. */
	gate: string;
	/** "keep": the row is added when the condition holds; "drop": the loop skips the row when it holds. */
	gateKind: "keep" | "drop";
	/** No print in the loop for a dropped row. */
	silent: boolean;
}

const strip = (l: string): string => l.replace(/\/\/.*$/, "").replace(/"(?:\\.|[^"\\])*"/g, '""');

function blockEnd(code: string[], from: number): number {
	let depth = 0;
	let opened = false;
	for (let k = from; k < code.length; k++) {
		for (const ch of code[k]!) {
			if (ch === "{") {
				depth++;
				opened = true;
			} else if (ch === "}") depth--;
		}
		if (opened && depth <= 0) return k;
		if (!opened && k > from) return k; // a one-statement body
	}
	return code.length - 1;
}

const PRINTS = /\bSystem\.(?:out|err)\.print|\b(?:log|logger|LOG)\.\w+\s*\(/;

/** The drop site in one Java file, or undefined when the file has no such shape. */
export function findRowDrop(path: string, text: string): RowDrop | undefined {
	if (!/\.java$/.test(path)) return undefined;
	const raw = text.split(/\r?\n/);
	const code = raw.map(strip);
	const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1];
	const cls = /\b(?:public\s+)?(?:final\s+)?class\s+([A-Z]\w*)/.exec(text)?.[1];
	if (!cls) return undefined;
	const declOf = (name: string) => {
		const at = code.findIndex((l) => new RegExp(`\\bstatic\\b[^=;(]*\\b${name}\\s*\\(\\s*(?:final\\s+)?String\\s+\\w+\\s*\\)`).test(l));
		return at < 0 ? undefined : at;
	};
	for (let i = 0; i < code.length; i++) {
		const loop = /\bfor\s*\(\s*(?:final\s+)?String\s+(\w+)\s*:\s*[\w.()]+\.split\s*\(/.exec(code[i]!);
		if (!loop) continue;
		const end = blockEnd(code, i);
		const body = code.slice(i + 1, end + 1);
		if (!body.some((l) => /\.add\s*\(/.test(l))) continue;
		const rowVars = [loop[1]!];
		for (const l of body) {
			const alias = /\bString\s+(\w+)\s*=\s*(\w+)(?:\.trim\(\)|\.strip\(\))?\s*;/.exec(l);
			if (alias && rowVars.includes(alias[2]!)) rowVars.push(alias[1]!);
		}
		const isRow = (arg: string) => rowVars.includes(arg.trim().replace(/\.(?:trim|strip)\(\)$/, ""));
		for (let k = i + 1; k <= end; k++) {
			const l = code[k]!;
			// `T r = m(row);` then an `if` on r.
			const assigned = /\b[\w<>[\]]+\s+(\w+)\s*=\s*(\w+)\s*\(([^()]*)\)\s*;/.exec(l);
			// `if (m(row) …)` directly.
			const direct = /\bif\s*\((.*)\)/.exec(l);
			let method: string | undefined;
			let resultVar: string | undefined;
			let gateAt = -1;
			if (assigned && isRow(assigned[3]!) && declOf(assigned[2]!) !== undefined) {
				method = assigned[2]!;
				resultVar = assigned[1]!;
				for (let g = k + 1; g <= end; g++) {
					const cond = /\bif\s*\((.*)\)/.exec(code[g]!);
					if (cond && new RegExp(`\\b${resultVar}\\b`).test(cond[1]!)) {
						gateAt = g;
						break;
					}
				}
			} else if (direct) {
				const call = /\b(\w+)\s*\(([^()]*)\)/g;
				for (const c of direct[1]!.matchAll(call)) if (isRow(c[2]!) && declOf(c[1]!) !== undefined) method = c[1]!;
				if (method) gateAt = k;
			}
			if (!method || gateAt < 0) continue;
			const gateLine = code[gateAt]!;
			const cond = condition(raw[gateAt]!) ?? condition(gateLine)!;
			// A skip: `if (c) continue;`, `if (c) { …; continue; }` on one line, or a block whose body ends in `continue;`.
			const blockOf = /\{\s*$/.test(gateLine) ? code.slice(gateAt + 1, blockEnd(code, gateAt)) : [];
			const dropKind = /\)\s*(?:\{[^{}]*)?\bcontinue\s*;/.test(gateLine) || (blockOf.some((b) => /^\s*continue\s*;/.test(b)) && !blockOf.some((b) => /\.add\s*\(/.test(b)));
			let silent: boolean;
			if (dropKind) {
				// The skip prints nothing when its own block has no print.
				const blk = /\{\s*$/.test(gateLine) ? code.slice(gateAt, blockEnd(code, gateAt) + 1) : [gateLine];
				silent = !blk.some((b) => PRINTS.test(b));
			} else {
				const blkEnd = blockEnd(code, gateAt);
				if (!code.slice(gateAt, blkEnd + 1).some((b) => /\.add\s*\(/.test(b))) continue;
				// A dropped row is told only by an `else` (or a print after the block that runs for it).
				const elseLines = /^\s*\}?\s*else\b/.test(code[blkEnd] ?? "") || /^\s*else\b/.test(code[blkEnd + 1] ?? "") ? code.slice(blkEnd, blockEnd(code, blkEnd + (/else/.test(code[blkEnd]!) ? 0 : 1)) + 1) : [];
				silent = !elseLines.some((b) => PRINTS.test(b));
			}
			return {
				path,
				className: pkg ? `${pkg}.${cls}` : cls,
				loopLine: i + 1,
				loopText: raw[i]!.trim(),
				rowVars,
				method,
				declLine: declOf(method)! + 1,
				callLine: k + 1,
				callText: raw[k]!.trim(),
				...(resultVar ? { resultVar } : {}),
				gateLine: gateAt + 1,
				gate: cond,
				gateKind: dropKind ? "drop" : "keep",
				silent,
			};
		}
	}
	return undefined;
}

/** The condition of the `if` on a line, by its parentheses. */
function condition(line: string): string | undefined {
	const at = /\bif\s*\(/.exec(line);
	if (!at) return undefined;
	let depth = 0;
	const from = at.index + at[0].length - 1;
	for (let k = from; k < line.length; k++) {
		if (line[k] === "(") depth++;
		else if (line[k] === ")" && --depth === 0) return line.slice(from + 1, k).trim();
	}
	return undefined;
}

const javaString = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;

export const PROBE_MARK = "KRONYX_PROBE";

/** A command that calls `site.method` on each input and prints what it returns, one marked line per input. `cp` is
 *  the classpath the check's own `java` call uses. */
export function probeCommand(site: RowDrop, inputs: readonly string[], cp: string): string {
	const src = [
		"import java.lang.reflect.*;",
		"public class Probe {",
		"  public static void main(String[] args) throws Exception {",
		`    Class<?> c = Class.forName(${javaString(site.className)});`,
		`    Method m = c.getDeclaredMethod(${javaString(site.method)}, String.class);`,
		"    m.setAccessible(true);",
		`    String[] in = { ${inputs.map(javaString).join(", ")} };`,
		"    for (int i = 0; i < in.length; i++) {",
		"      Object r;",
		"      try { r = m.invoke(null, in[i]); } catch (InvocationTargetException e) { r = \"threw \" + e.getCause(); }",
		`      System.out.println("${PROBE_MARK} " + i + " " + r);`,
		"    }",
		"  }",
		"}",
	].join("\n");
	return `mkdir -p target/kronyx-probe && cat > target/kronyx-probe/Probe.java <<'KRONYX_PROBE_EOF' && java -cp ${cp} target/kronyx-probe/Probe.java\n${src}\nKRONYX_PROBE_EOF`;
}

/** The classpath argument of the last `java` call in a command, as written (quotes kept), else `target/classes`. */
export function javaClasspath(command: string): string {
	const all = [...command.matchAll(/\bjava\s+(?:-cp|-classpath|--class-path)\s+("[^"]*"|'[^']*'|\S+)/g)];
	return all.at(-1)?.[1] ?? "target/classes";
}

/** The method's answer per input index, from the probe's output. */
export function parseProbe(output: string, count: number): Array<string | undefined> {
	const out: Array<string | undefined> = new Array(count).fill(undefined);
	for (const m of output.matchAll(new RegExp(`^${PROBE_MARK} (\\d+) (.*)$`, "gm"))) {
		const i = Number(m[1]);
		if (i < count) out[i] = m[2]!.trim();
	}
	return out;
}

/** Whether the gate holds for a returned value, when that can be read off: `r >= 0`, `r != null`, `!r`, `r`. */
export function gateHolds(site: RowDrop, returned: string): boolean | undefined {
	const v = site.resultVar;
	const gate = site.gate.replace(/\s+/g, " ").trim();
	if (v) {
		const cmp = new RegExp(`^${v} (>=|>|<=|<|==|!=) (-?\\d+(?:\\.\\d+)?)[dDfFlL]?$`).exec(gate) ?? new RegExp(`^${v}\\s*(>=|>|<=|<|==|!=)\\s*(-?\\d+(?:\\.\\d+)?)[dDfFlL]?$`).exec(gate);
		const n = Number(returned);
		if (cmp && Number.isFinite(n)) {
			const k = Number(cmp[2]);
			return { ">=": n >= k, ">": n > k, "<=": n <= k, "<": n < k, "==": n === k, "!=": n !== k }[cmp[1] as ">="];
		}
		if (new RegExp(`^${v}\\s*(!=|==)\\s*null$`).test(gate)) return /!=/.test(gate) ? returned !== "null" : returned === "null";
		if (gate === v && /^(true|false)$/.test(returned)) return returned === "true";
		if (gate === `!${v}` && /^(true|false)$/.test(returned)) return returned === "false";
		return undefined;
	}
	const call = new RegExp(`^(!?)${site.method}\\([^()]*\\)$`).exec(gate);
	if (call && /^(true|false)$/.test(returned)) return (returned === "true") !== (call[1] === "!");
	return undefined;
}


/** The probe in words: where rows are read, which line decides, what the method returned, how many were kept. */
export function renderRowProbe(p: RowProbe): string {
	const file = p.path.split("/").pop();
	const first = p.inputs[0];
	if (!first) return "";
	const rule = p.gateKind === "keep" ? `keeps a row only when \`${p.gate}\`` : `skips a row when \`${p.gate}\``;
	const parts = [
		`It printed none of the ${p.expected} row${p.expected === 1 ? "" : "s"} the check expects. In ${file}, line ${p.loopLine} reads the printed rows one by one (\`${p.loopText}\`), line ${p.callLine} calls \`${p.method}\` (declared at line ${p.declLine}) on each (\`${p.callText}\`), and line ${p.gateLine} ${rule}.`,
	];
	if (first.returned !== undefined) {
		const verdict = first.kept === false ? `, so line ${p.gateLine} drops it` : first.kept === true ? `, so line ${p.gateLine} keeps it` : "";
		parts.push(`The harness called \`${p.method}\` on the first row exactly as it is printed, \`${first.value}\`: it returned ${first.returned}${verdict}.`);
		if (first.kept === false) parts.push(`Read ${p.expected}, kept 0${p.silent ? ", and a dropped row prints no message, so the run said nothing about them" : ""}.`);
	}
	for (const other of p.inputs.slice(1)) if (other.returned !== undefined) parts.push(`On \`${other.value}\` alone it returns ${other.returned}${other.kept === true ? ", which the condition keeps" : other.kept === false ? ", which the condition drops too" : ""}.`);
	if (first.kept === false) parts.push(`Change what line ${p.callLine} passes to \`${p.method}\`, or what \`${p.method}\` returns for such a line.`);
	return parts.join(" ");
}

/** A static one-parameter method's declaration as written: its parameter's Java type and its return type. */
export function staticSignature(lines: readonly string[], declared: number): { param: string; returns: string } | undefined {
	const d = /\bstatic\s+(?:final\s+)?([\w<>[\]]+)\s+\w+\s*\(\s*(?:final\s+)?([\w<>[\]]+)\s+\w+\s*\)/.exec(lines[declared - 1] ?? "");
	return d ? { returns: d[1]!, param: d[2]! } : undefined;
}

const NUMERIC: Record<string, string> = { long: "long.class", int: "int.class", double: "double.class", float: "float.class", Long: "Long.class", Integer: "Integer.class", Double: "Double.class" };

/** A Java literal of `value` for a parameter of type `param`, or undefined when it cannot be one. */
export function javaLiteral(param: string, value: string | number): string | undefined {
	if (param === "String") return typeof value === "string" ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : undefined;
	const n = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(n)) return undefined;
	if (/^(?:long|Long)$/.test(param)) return Number.isInteger(n) ? `${n}L` : undefined;
	if (/^(?:int|Integer)$/.test(param)) return Number.isInteger(n) && Math.abs(n) < 2 ** 31 ? `${n}` : undefined;
	if (/^(?:double|Double|float)$/.test(param)) return `${n}${Number.isInteger(n) ? ".0" : ""}${param === "float" ? "f" : ""}`;
	return undefined;
}

/** A command that calls `className.method(arg)` for each literal and prints what it returns, one marked line each. */
export function methodProbeCommand(className: string, method: string, param: string, literals: readonly string[], cp: string): string | undefined {
	const cls = param === "String" ? "String.class" : NUMERIC[param];
	if (!cls) return undefined;
	const src = [
		"import java.lang.reflect.*;",
		"public class Probe {",
		"  public static void main(String[] args) throws Exception {",
		`    Method m = Class.forName("${className}").getDeclaredMethod("${method}", ${cls});`,
		"    m.setAccessible(true);",
		...literals.map((lit, i) => `    { Object r; try { r = m.invoke(null, ${lit}); } catch (InvocationTargetException e) { r = "threw " + e.getCause(); } System.out.println("${PROBE_MARK} ${i} " + r); }`),
		"  }",
		"}",
	].join("\n");
	return `mkdir -p target/kronyx-probe && cat > target/kronyx-probe/Probe.java <<'KRONYX_PROBE_EOF' && java -cp ${cp} target/kronyx-probe/Probe.java\n${src}\nKRONYX_PROBE_EOF`;
}
