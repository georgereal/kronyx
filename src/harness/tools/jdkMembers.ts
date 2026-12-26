/**
 * The public methods of a JDK class, read with `javap` (review of r39: `pb.args(args)` and `proc.exitCode()` got no hint,
 * so the model guessed names). A fact about the platform, read locally and cached per class. vscode-free.
 */
import { execFileSync } from "node:child_process";

export interface JdkMethod {
	name: string;
	/** Number of parameters (`String...` is one). */
	params: number;
}

/** The methods in `javap -public` output (constructors and fields skipped). */
export function parseJavapMethods(text: string): JdkMethod[] {
	const out: JdkMethod[] = [];
	for (const line of text.split("\n")) {
		const m = /^\s*public\s+(?:(?:static|final|abstract|synchronized|native|default)\s+)*(?:<[^>]*>\s+)?(.+?)\s+(\w+)\((.*)\)(?:\s+throws\s+[\w.$,\s]+)?;\s*$/.exec(line);
		if (!m) continue;
		// A constructor has no return type: the text before its name is the class name alone (with its package).
		const params = m[3]!.trim() ? splitTopLevel(m[3]!).length : 0;
		out.push({ name: m[2]!, params });
	}
	return out;
}

/** Commas outside `<…>`: `Map<String, List<X>>` is one parameter. */
function splitTopLevel(params: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let cur = "";
	for (const ch of params) {
		if (ch === "<") depth++;
		if (ch === ">") depth--;
		if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
	}
	if (cur.trim()) parts.push(cur);
	return parts;
}

const cache = new Map<string, JdkMethod[] | undefined>();

/** A JDK class's public methods, or undefined when javap does not know the class. */
export function jdkMembers(fqn: string): JdkMethod[] | undefined {
	if (cache.has(fqn)) return cache.get(fqn);
	let result: JdkMethod[] | undefined;
	try {
		const text = execFileSync("javap", ["-public", fqn], { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
		result = parseJavapMethods(text);
	} catch {
		result = undefined;
	}
	cache.set(fqn, result);
	return result;
}

const DEFAULT_PACKAGES = ["java.lang", "java.util", "java.io", "java.nio.file", "java.util.concurrent", "java.math", "java.time"];

/** The JDK class a simple name refers to: an explicit import, a wildcard import, else the common packages. */
export function resolveJdkType(simple: string, imports: readonly string[]): string | undefined {
	const candidates: string[] = [];
	for (const imp of imports) {
		const explicit = /^import\s+([\w.]+)\.(\w+);/.exec(imp.trim());
		if (explicit && explicit[2] === simple) candidates.push(`${explicit[1]}.${simple}`);
		const wild = /^import\s+([\w.]+)\.\*;/.exec(imp.trim());
		if (wild) candidates.push(`${wild[1]}.${simple}`);
	}
	candidates.push(...DEFAULT_PACKAGES.map((p) => `${p}.${simple}`));
	return candidates.find((fqn) => jdkMembers(fqn) !== undefined);
}
