/**
 * Rendering of language-server label shapes (vscode-free, structural types).
 *
 * VS Code completion labels may be a string or a `CompletionItemLabel` object, and
 * parameter labels may be a string or a `[start, end]` offset pair into the signature
 * label. Interpolating them directly printed `[object Object]` and `3,10` into model-facing
 * tool output (measured qwen 2m-r3/r5: get_repair_context completions were all
 * "[object Object]").
 */

export type CompletionLabelLike = string | { label: string; detail?: string; description?: string };

export function completionLabelText(label: CompletionLabelLike): string {
	if (typeof label === "string") return label;
	return `${label.label}${label.detail ?? ""}`;
}

export function parameterLabelText(label: string | [number, number], signatureLabel: string): string {
	return typeof label === "string" ? label : signatureLabel.slice(label[0], label[1]);
}

/**
 * search_symbols' empty answer. The workspace-symbol index (jdtls) covers project symbols and
 * dependency TYPES, never dependency members — so "OPCPackage.getPartsByName" or "getPartsByName"
 * can find nothing while the method is real. The old text said the symbol "may not exist under that
 * name", which qwen 2m-r5 read as proof real methods were absent (audit F7). A member-shaped query is
 * answered with what the index can't see and where the members are.
 */
export function noSymbolMatchText(terms: readonly string[], available?: ReadonlySet<string>): string {
	const quoted = terms.map((t) => `"${t}"`).join(", ") || "that query";
	const typeApi = !available || available.has("get_type_api");
	const memberShaped = terms.some((t) => /\.[a-z_]\w*$/.test(t) || /^[a-z_]\w*$/.test(t));
	const memberHint = typeApi
		? "Library methods and fields are not in this index: get_type_api (type, member) lists a class's real members with signatures."
		: "Library methods and fields are not in this index: inspect the class's members with javap.";
	if (memberShaped) return `No symbol matching ${quoted}. This index searches project symbols and dependency TYPE names only — an empty result says nothing about whether a library method exists. ${memberHint}`;
	return `No symbol matching ${quoted} in the project or its dependencies' indexed types. ${typeApi ? "If it is a library class you expected, get_type_api with the name lists the closest real class names." : "If it is a library class you expected, check the dependency's real package names (javap / jar listing) instead of guessing."} ${memberHint}`;
}
