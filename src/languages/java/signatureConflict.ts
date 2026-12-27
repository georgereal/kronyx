/**
 * Signature conflicts with pinned tests (vscode-free). A write can keep a method's name and still change its
 * shape: `read()` going from `String` to `List<String>`, or from printing to returning. The existing tests
 * that call the method were written against the old shape, so each new write flips the file between two
 * designs (eval adv-solar-v4: 15 rewrites of one reader, each breaking the test the last one fixed). This module
 * finds those changes and the test lines that pin the old shape, so the decision is named once, up front.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { testFiles } from "../../harness/tools/formatContracts";

export interface SignatureChange {
	name: string;
	before: string;
	after: string;
}

export interface SignatureConflict extends SignatureChange {
	/** Test lines that call the method. */
	calls: Array<{ path: string; line: number; text: string }>;
}

/** A Java method declaration: modifiers, a return type, the name, the parameter list. */
const METHOD = /^\s*((?:(?:public|protected|private|static|final|synchronized|abstract)\s+)+)([\w<>\[\],.? ]+?)\s+(\w+)\s*\(([^()]*)\)/;
const NOT_A_RETURN_TYPE = new Set(["return", "new", "else", "throw", "case"]);

/** Declared method signatures, keyed by name. A constructor has no return type, so it never matches. */
export function javaMethodSignatures(text: string): Map<string, string[]> {
	const out = new Map<string, string[]>();
	for (const line of text.split("\n")) {
		const m = METHOD.exec(line);
		if (!m) continue;
		const [, modifiers, returns, name, params] = m;
		if (NOT_A_RETURN_TYPE.has(returns!.trim())) continue;
		const sig = `${modifiers!.trim()} ${returns!.trim()} ${name}(${params!.replace(/\s+/g, " ").trim()})`;
		out.set(name!, [...(out.get(name!) ?? []), sig]);
	}
	return out;
}

/** Methods whose declared shape changed against what was last seen: the name survives, but none of its old
 *  signatures does. A name that disappeared is a different finding (the shrinking-overwrite check names it). */
export function signatureChanges(was: Map<string, string[]>, after: string): SignatureChange[] {
	const now = javaMethodSignatures(after);
	const out: SignatureChange[] = [];
	for (const [name, oldSigs] of was) {
		const newSigs = now.get(name);
		if (!newSigs || newSigs.some((s) => oldSigs.includes(s))) continue;
		out.push({ name, before: oldSigs[0]!, after: newSigs[0]! });
	}
	return out;
}

/** The shape each method was last seen with. Memory, not the previous copy: a rewrite that drops the method for
 *  one step and brings it back (adv-solar-v4 T24) must still be compared with its last real shape. */
export function rememberSignatures(known: Map<string, string[]>, text: string): void {
	for (const [name, sigs] of javaMethodSignatures(text)) known.set(name, sigs);
}

/** Parameters in a declared signature (`… name(A a, B b)` → 2), or the arguments at a call site starting at the
 *  `(` index; undefined when the call's parentheses do not close on the line. Generic commas do not split. */
function countArgs(text: string, open: number): number | undefined {
	let depth = 0;
	let angle = 0;
	let count = 0;
	let any = false;
	for (let i = open; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === "(") {
			depth++;
			if (depth === 1) continue;
		} else if (ch === ")") {
			depth--;
			if (depth === 0) return any ? count + 1 : 0;
		} else if (ch === "<") angle++;
		else if (ch === ">") angle = Math.max(0, angle - 1);
		else if (ch === "," && depth === 1 && angle === 0) count++;
		if (depth >= 1 && !/\s/.test(ch)) any = true;
	}
	return undefined;
}

export function paramCount(signature: string): number | undefined {
	const open = signature.indexOf("(");
	return open < 0 ? undefined : countArgs(signature, open);
}

/** Test lines that call `owner`'s method `name`, at most `cap`. A call counts only when its receiver is the class:
 *  `Owner.name(`, `new Owner(…).name(`, or a variable the file declares as `Owner` — a bare name match also hit
 *  `runnable.run()` (adv-solar-v17 T34). When `arity` is given (the parameter count changed), a call whose argument
 *  count already fits the new shape is not a conflict: v17 T52 named calls that matched the method as rewritten. */
export function testCallsOf(root: string, name: string, cap: number, owner?: string, arity?: number): Array<{ path: string; line: number; text: string }> {
	const re = new RegExp(`\\b${name}\\s*\\(`, "g");
	const out: Array<{ path: string; line: number; text: string }> = [];
	for (const rel of testFiles(root)) {
		let text: string;
		try {
			text = fs.readFileSync(path.join(root, rel), "utf8");
		} catch {
			continue;
		}
		const lines = text.split("\n");
		const vars = new Set<string>();
		if (owner) for (const m of text.matchAll(new RegExp(`\\b${owner}(?:<[^>]*>)?\\s+(\\w+)\\s*[=;,)]`, "g"))) vars.add(m[1]!);
		for (let i = 0; i < lines.length && out.length < cap; i++) {
			const line = lines[i]!;
			for (const m of line.matchAll(re)) {
				const before = line.slice(0, m.index);
				if (owner) {
					const receiver = /(?:\b(\w+)|\))\s*\.\s*$/.exec(before);
					if (!receiver) continue;
					const ok = receiver[1] === owner || (receiver[1] !== undefined && vars.has(receiver[1])) || (!receiver[1] && new RegExp(`\\bnew\\s+${owner}\\b`).test(before));
					if (!ok) continue;
				}
				if (arity !== undefined) {
					const n = countArgs(line, m.index! + m[0].length - 1);
					if (n === arity) continue;
				}
				out.push({ path: rel, line: i + 1, text: line.trim().slice(0, 160) });
				break;
			}
		}
		if (out.length >= cap) break;
	}
	return out;
}

/** The conflict as a fact: what changed, which test calls still use the old shape, and the two ways out. It sits in
 *  the Facts block until the file is written again, so it states no demand to answer (v17: "Decision needed… say
 *  which in one line" was re-asked every turn, and the model answered it for 40 turns instead of editing). */
export function signatureConflictText(file: string, c: SignatureConflict): string {
	const calls = c.calls.length ? c.calls.map((x) => `  - ${x.path}:${x.line}: ${x.text}`).join("\n") : "  (no test calls it)";
	return `${file}: ${c.name} changed from \`${c.before}\` to \`${c.after}\`. These test calls still use the old shape:\n${calls}\nTo fix: keep the old signature and add the new behavior as a new method, or update those test calls in the same batch as the change. Pick one and do not switch the method back.`;
}
