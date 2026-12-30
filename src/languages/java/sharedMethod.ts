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

const RANK = { ok: 0, unused: 1, private: 2, missing: 3 } as const;

/** Where the method stands. Known by its name, or by its return type under another name. `program` is the file the program
 *  starts in: a private method there is in reach of it, elsewhere it is not. A call from the declaring class alone does not
 *  count (adv-focus-r19: a private `readAllRows`, called only by the method beside it that prints). */
export function sharedState(files: ReadonlyArray<{ path: string; text: string }>, method: SharedMethod, program: string | undefined): SharedState {
	const code = files.map((f) => ({ path: f.path, text: blankStringsAndComments(f.text) }));
	const want = typeKey(method.returns);
	let best: SharedState = { status: "missing" };
	for (const f of code) {
		for (const d of f.text.matchAll(/^[ \t]*((?:(?:public|protected|private|static|final|synchronized|abstract|default)\s+)*)([\w.<>[\],? ]+?)\s+(\w+)\s*\(([^;{}()]*)\)[^;{}()]*\{/gm)) {
			const [whole, mods, returns, name] = d as unknown as [string, string, string, string];
			if (/^(?:new|return|else|throw)\b/.test(returns) || !(name === method.name || (telling(want) && typeKey(returns) === want))) continue;
			const line = f.text.slice(0, d.index + whole.indexOf(whole.trim())).split("\n").length;
			const inProgram = f.path === program;
			const calls = new RegExp(String.raw`(?:\b|::)${name}\b(?=\s*\(|\s*[,;)])`);
			const own = f.text.slice(0, d.index) + " ".repeat(whole.length) + f.text.slice(d.index + whole.length);
			const used = code.some((o) => (o.path === f.path ? inProgram && calls.test(own) : calls.test(o.text)));
			const status = !inProgram && /\bprivate\b/.test(mods) ? "private" : used ? "ok" : "unused";
			if (RANK[status] < RANK[best.status]) best = { status, name, path: f.path, line };
		}
	}
	return best;
}
