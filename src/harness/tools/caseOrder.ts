/**
 * A sort that the request says is case-insensitive, with a String key compared case-sensitively. nemotron adv-pkg-r39:
 * `Comparator.comparing((Row r) -> r.reponame)` put "Gamma Utils" before "alpha"; the case-insensitive order sat on the
 * tie-breaker only, and the check failed for 10+ turns. vscode-free.
 */
export function caseSensitiveKeyLines(source: string): Array<{ line: number; fix: string; key: string }> {
	const out: Array<{ line: number; fix: string; key: string }> = [];
	source.split("\n").forEach((text, i) => {
		// `Comparator.comparing(<lambda>)` with one argument: the key's natural (case-sensitive) order.
		const m = /Comparator\.comparing\((\((?:\w+\s+)?\w+\)|\w+)\s*->\s*([\w.]+)\)/.exec(text);
		if (!m) return;
		out.push({ line: i + 1, key: m[2]!, fix: `\`Comparator.comparing(${m[1]} -> ${m[2]}, String.CASE_INSENSITIVE_ORDER)\`, if ${m[2]} is a String` });
	});
	return out;
}
