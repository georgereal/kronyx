/** A reporter for Node's own test runner, loaded by it: one line of JSON per test. Its built-in XML form leaves out the file
 *  and line of a test and prints nested values as `[Object]`. */
export const NODE_REPORTER = `import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
const shown = (v) => { const t = inspect(v, { depth: 8, breakLength: Infinity, compact: true, maxStringLength: 400, maxArrayLength: 60 }); return t.length > 800 ? t.slice(0, 800) + "…" : t; };
const places = (stack) => [...String(stack ?? "").matchAll(/(?:file:\\/\\/)?(\\/[^:()\\n]+):(\\d+):\\d+/g)].map((m) => [m[1], Number(m[2])]);
export default async function* (source) {
	for await (const { type, data } of source) {
		if (type !== "test:pass" && type !== "test:fail") continue;
		if (data.details?.type === "suite" && type === "test:pass") continue;
		const error = data.details?.error;
		if (error?.failureType === "subtestsFailed") continue;
		// Node 18 names the file by its address.
		const file = String(data.file ?? "").startsWith("file:") ? fileURLToPath(data.file) : data.file;
		const t = { name: data.name, file, line: data.line, skipped: data.skip !== undefined && data.skip !== false || data.todo !== undefined && data.todo !== false };
		if (type === "test:fail" && !t.skipped) {
			t.failed = true;
			const cause = error?.cause ?? error;
			const e = cause !== null && typeof cause === "object" ? cause : { message: String(cause) };
			const at = places(e.stack).find((p) => p[0] === file);
			if (at) t.line = at[1];
			const assertion = e.code === "ERR_ASSERTION";
			t.threw = !assertion && !!e.stack;
			t.message = (e.name && !String(e.message).startsWith(e.name) ? e.name + ": " : "") + (e.message ?? "");
			if (assertion && "expected" in e && "actual" in e) { t.expected = shown(e.expected); t.was = shown(e.actual); }
		}
		yield JSON.stringify(t) + "\\n";
	}
	yield JSON.stringify({ end: true }) + "\\n";
}
`;
