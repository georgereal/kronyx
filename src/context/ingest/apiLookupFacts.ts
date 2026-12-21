/**
 * API lookups as facts (vscode-free, pure). A hover, signature or member list from a language-intel
 * tool is ground truth about the project's classpath — it belongs in the Facts block, not in history
 * where generic compression ages it into a pointer.
 *
 * Measured qwen 2m-r5 (audit F3): the T32 hover answered exactly —
 * `List<PackagePart> OPCPackage.getPartsByName(Pattern namePattern)` — was a 110-char pointer cut
 * mid-identifier ("…OPCPackage.getPart…") from T34 on; the model then searched for that cut name.
 */

/** Tools whose successful output carries API facts worth keeping. */
export const API_LOOKUP_TOOLS: ReadonlySet<string> = new Set(["get_type_api", "get_symbol_context", "get_repair_context", "get_signature_help"]);

const TYPE_API_LINES = 10;
const LINE_CAP = 240;

/** Markdown `[text](command:…)` / `(jdt:…)` links in hover text are editor-internal URIs (measured
 *  ~1.5k chars per POI hover) — keep the text, drop the target. */
export function cleanHoverMarkdown(text: string): string {
	return text
		.replace(/\[([^\]]*)\]\((?:command|jdt|file):[^)\s]*\)/g, "$1")
		.replace(/^\s*Source:\s*\*?([^*\n]+?)\*?\s*$/gm, "Source: $1");
}

/** The fact lines of one language-intel result: signature lines only, never docs or quick fixes. */
export function apiFactLines(tool: string, output: string): string[] {
	if (!API_LOOKUP_TOOLS.has(tool) || !output || output.startsWith("Refused") || output.startsWith("[")) return [];
	const out: string[] = [];
	const push = (l: string) => {
		const t = l.trim().replace(/\s+/g, " ");
		if (t && t.length <= LINE_CAP && !out.includes(t)) out.push(t);
	};
	if (tool === "get_type_api") {
		const lines = output.split("\n");
		const header = lines[0] ?? "";
		// Only a resolved class answer is a fact; "No class named…"/"Several classes…" are lookups that missed.
		if (!/ — \d+ public member\(s\)$/.test(header)) return [];
		const fq = header.replace(/ \(.*$/, "").replace(/ — .*$/, "");
		const members = lines.slice(1).filter((l) => /^\s{2}\S/.test(l) && !l.includes("…")).slice(0, TYPE_API_LINES);
		// The asked-for member's documented contract is the fact a signature cannot carry (a call that
		// compiles yet misuses the API — qwen 2m-r2's convertColStringToIndex("A1")); other docs stay in history.
		const focus = /^(\w+) exists — /m.exec(output)?.[1];
		push(`${fq}:`);
		for (const m of members) {
			const sig = m.trim();
			const next = lines[lines.indexOf(m) + 1] ?? "";
			const doc = focus && sig.split("(")[0]!.split(/\s+/).pop() === focus && next.startsWith("    /** ") ? next.trim().slice(4).replace(/\s*\*\/$/, "") : "";
			const room = LINE_CAP - sig.length - 5;
			push(doc && room > 40 ? `  ${sig} — ${doc.length > room ? `${doc.slice(0, room - 1).trimEnd()}…` : doc}` : `  ${sig}`);
		}
		const nested = lines.find((l) => l.startsWith("Nested types:"));
		if (nested) push(`  ${nested}`);
		return out;
	}
	// Hover fences: the declaration line(s) of ```java / ```ts blocks.
	for (const m of output.matchAll(/```[\w-]*\n([\s\S]*?)```/g)) {
		const decl = m[1]!.split("\n").map((l) => l.trim()).filter(Boolean);
		if (decl.length && decl.length <= 3) decl.forEach(push);
	}
	// "Signature:" sections (get_repair_context / get_signature_help).
	for (const m of output.matchAll(/^Signature:\n((?:[ \t]+\S.*\n?)+)/gm)) m[1]!.split("\n").forEach(push);
	return out;
}

/** Identifiers a fact line names (simple names), for relevance to the current failure. */
export function factIdentifiers(text: string): Set<string> {
	const ids = new Set<string>();
	for (const m of text.matchAll(/[A-Za-z_][\w$]*/g)) for (const part of m[0].split("$")) if (part.length >= 3) ids.add(part);
	return ids;
}
