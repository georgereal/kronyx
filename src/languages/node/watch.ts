import type { WatchRules } from "../engine/watch";

/** `typed`: a TypeScript file. The helper is a function declaration, so it is there before the tests run. */
export const nodeWatch = (typed: boolean): WatchRules => ({
	assigns: /^\s+(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+?)?\s*=(?![=>])/,
	record: (n, name) => `; kronyxKeep_(${n}, ${name});`,
	helper: (out) => helper(out, typed),
	byLine: true,
});

/** Writes values down, and the files they name that were written to since (`F` and the value's number). */
function helper(out: string, typed: boolean): string {
	const any = typed ? ": any" : "", world = typed ? "(globalThis as any)" : "globalThis";
	return `function kronyxKeep_(n${any}, v${any}) {
	try {
		const fs${any} = ${world}.process.getBuiltinModule("node:fs");
		const files${any} = (${world}[${JSON.stringify(`kronyx ${out}`)}] ??= new Map());
		const line = (k${any}, s${any}) => fs.appendFileSync(${JSON.stringify(out)}, k + "\\t" + ${world}.Buffer.from(s).toString("base64") + "\\n");
		const stamp = (p${any}) => { const s${any} = fs.statSync(p, { bigint: true, throwIfNoEntry: false }); return s?.isFile() ? s.mtimeNs + " " + s.size : undefined; };
		for (const [key, was] of files) { const now = stamp(was[2]); if (!now) files.delete(key); else if (now !== was[1]) { was[1] = now; line("F" + was[0], ""); } }
		try { const at = typeof v === "string" && v.length < 1000 ? stamp(v) : undefined; if (at && !files.has(n + " " + v)) files.set(n + " " + v, [n, at, v]); } catch {}
		line(n, (typeof v === "string" ? v : ${world}.process.getBuiltinModule("node:util").inspect(v, { depth: 6, breakLength: Infinity, maxArrayLength: 200 })).slice(0, 20000));
	} catch {}
}`;
}
