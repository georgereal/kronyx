/** Which class is the program, and which one a command starts (vscode-free). */
import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { isTestPath } from "../../harness/tools/requirementCheck";

export const read = (root: string, rel: string): string | undefined => {
	try {
		const abs = path.join(root, rel);
		return statSync(abs).size > 400_000 ? undefined : readFileSync(abs, "utf8");
	} catch {
		return undefined;
	}
};
export const stem = (p: string): string => path.basename(p).replace(/\.[^.]+$/, "");

/** The project's main class, fully qualified: exec.mainClass, else the entry point's package and name. */
export function mainClass(root: string, files: readonly string[]): string | undefined {
	const pom = read(root, "pom.xml");
	const declared = pom && /<exec\.mainClass>([^<]+)<\/exec\.mainClass>/.exec(pom)?.[1]?.trim();
	if (declared) return declared;
	for (const f of files) {
		if (!f.endsWith(".java") || isTestPath(f)) continue;
		const text = read(root, f);
		if (!text || !/\bstatic\s+void\s+main\s*\(/.test(text)) continue;
		const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
		return pkg ? `${pkg}.${stem(f)}` : stem(f);
	}
	return undefined;
}

/** The class a `java` command starts, past its options (`-cp target/classes` takes the next word too). */
export function javaMainClass(command: string): string | undefined {
	// A quoted argument is one word: the classpath is often "target/classes:$(cat target/cp.txt)", with a space in it.
	const words = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
	const at = words.findIndex((w) => w === "java");
	if (at < 0) return undefined;
	for (let i = at + 1; i < words.length; i++) {
		const w = words[i]!;
		if (w === "-cp" || w === "-classpath" || w === "--class-path") { i++; continue; }
		if (w.startsWith("-")) continue;
		const m = /^([A-Za-z_][\w.$]*)$/.exec(w);
		return m ? m[1]!.split(".").pop()! : undefined;
	}
	return undefined;
}

/** The main class's source file, workspace-relative. */
export function mainClassFile(root: string, files: readonly string[]): string | undefined {
	const main = mainClass(root, files);
	return main ? files.find((f) => f.endsWith(`${main.replace(/\./g, "/")}.java`)) : undefined;
}
