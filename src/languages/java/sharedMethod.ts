/** The method a plan has its later tasks build on: its signature read from the plan's words, and what became of it in the code. */
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";
import type { SharedMethod, SharedState } from "../types";

const PRIMITIVE = /^(?:int|long|double|float|boolean|char|byte|short)(?:\[\])*$/;
const TYPE = String.raw`(?:[a-z]\w*\.)*[A-Za-z]\w*(?:<[^()=;]*?>)?(?:\[\])*`;

/** `List<Row> readRows(String path)` in a sentence. Prose with brackets ("Row model (url, name)") is no signature: each
 *  parameter needs a type and a name, and nothing stands between the name and its bracket. */
export function signatureIn(text: string): SharedMethod | undefined {
	for (const m of text.replace(/`/g, " ").matchAll(new RegExp(String.raw`(?<![\w.<])(${TYPE})\s+([a-z]\w*)\(([^()]*)\)`, "g"))) {
		const [, returns, name, params] = m as unknown as [string, string, string, string];
		// Prose such as "New main() method" is neither a return type nor a
		// callable shared API. The entry point is invoked by the runtime.
		if (name === "main" || !isType(returns) || /^(?:new|return)$/i.test(returns)) continue;
		if (!splitParams(params).every((p) => { const at = /^(?:final\s+)?(.+?)\s+\w+$/.exec(p); return !!at && isType(at[1]!); })) continue;
		return { text: `${returns} ${name}(${params.trim()})`, returns, name };
	}
	return undefined;
}

const isType = (t: string): boolean => PRIMITIVE.test(t.trim()) || /^(?:[a-z]\w*\.)*[A-Z]/.test(t.trim());

/** Split at the commas that are not inside `<…>`. */
function splitParams(params: string): string[] {
	const out: string[] = [];
	let depth = 0, from = 0;
	for (let i = 0; i <= params.length; i++) {
		const c = params[i];
		if (c === "<") depth++;
		else if (c === ">") depth--;
		else if (c === undefined || (c === "," && depth === 0)) { out.push(params.slice(from, i).trim()); from = i + 1; }
	}
	return out.filter(Boolean);
}

/** The type without spaces and package names. A name alone, `String` or a number, is too common to know a method by. */
const typeKey = (t: string): string => t.replace(/\s+/g, "").replace(/(?:[a-z]\w*\.)+(?=[A-Z])/g, "");
const telling = (t: string): boolean => !PRIMITIVE.test(t) && !/^(?:String|Object|Integer|Long|Double|Boolean)$/.test(t);

/** Annotations of the language itself: they say nothing about who calls a method. Any other one may hand it to a framework
 *  (`@GetMapping`, `@Bean`, `@ExceptionHandler`, `@Test`), and `@Override` to a caller of the parent type. */
const PLAIN_ANNOTATION = /^@(?:Deprecated|SuppressWarnings|SafeVarargs)\b/;

/** Whether something outside the project's own code may call the method: then no call of it here says nothing. `at` is where
 *  its declaration starts, `head` the annotations on the same line. */
function calledFromOutside(text: string, at: number, head: string): boolean {
	const found = [...head.matchAll(/@\w+/g)].map((m) => m[0]);
	for (const line of text.slice(0, at).split("\n").slice(0, -1).reverse()) {
		// Up to the end of what stands before it; a line of an annotation's own arguments has neither `;` nor `}`.
		if (/[;{}]\s*$/.test(line) && !/^\s*@/.test(line)) break;
		found.push(...[...line.matchAll(/@\w+/g)].map((m) => m[0]));
	}
	return found.some((a) => !PLAIN_ANNOTATION.test(a));
}

const METHOD = /^[ \t]*((?:@[\w.]+(?:\([^()\n]*\))?\s+)*)((?:(?:public|protected|private|static|final|synchronized|abstract|default)\s+)*)([\w.<>[\],? ]+?)\s+(\w+)\s*\(((?:[^;{}()]|\([^;{}()]*\))*)\)[^;{}()]*\{/gm;

const RANK = { ok: 0, unused: 1, private: 2, missing: 3 } as const;

/** Where the method stands. Known by its name, or by its return type under another name. `program` is the file the program
 *  starts in: a private method there is in reach of it, elsewhere it is not. A call from the declaring class alone does not
 *  count (adv-focus-r19: a private `readAllRows`, called only by the method beside it that prints). A class whose methods a
 *  framework calls is an entry too (nemotron tiers-r4-spring-rooms: "the program does not call `getRoomByName`" about a
 *  `@GetMapping`, eight turns in turn). */
export function sharedState(files: ReadonlyArray<{ path: string; text: string }>, method: SharedMethod, program: string | undefined): SharedState {
	const code = files.map((f) => ({ path: f.path, text: blankStringsAndComments(f.text) }));
	const want = typeKey(method.returns);
	let best: SharedState = { status: "missing" };
	for (const f of code) {
		const methods = [...f.text.matchAll(METHOD)];
		const entry = f.path === program || methods.some((d) => calledFromOutside(f.text, d.index, d[1]!));
		for (const d of methods) {
			const [whole, notes, mods, returns, name] = d as unknown as [string, string, string, string, string];
			if (/^(?:new|return|else|throw)\b/.test(returns) || !(name === method.name || (telling(want) && typeKey(returns) === want))) continue;
			const line = f.text.slice(0, d.index + whole.indexOf(whole.trim())).split("\n").length;
			const calls = new RegExp(String.raw`(?:\b|::)${name}\b(?=\s*\(|\s*[,;)])`);
			const own = f.text.slice(0, d.index) + " ".repeat(whole.length) + f.text.slice(d.index + whole.length);
			const used = code.some((o) => (o.path === f.path ? entry && calls.test(own) : calls.test(o.text)));
			const status = calledFromOutside(f.text, d.index, notes) ? "ok" : !entry && /\bprivate\b/.test(mods) ? "private" : used ? "ok" : "unused";
			if (RANK[status] < RANK[best.status]) best = { status, name, path: f.path, line };
		}
	}
	return best;
}
