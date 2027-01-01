import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";

/** A project file's text; undefined when it is not there or too large to be source (vscode-free). */
export const readText = (root: string, rel: string): string | undefined => {
	try {
		const abs = path.join(root, rel);
		return statSync(abs).size > 400_000 ? undefined : readFileSync(abs, "utf8");
	} catch { return undefined; }
};

/** When these files were last changed, as one text that differs when any of them does. */
export const changed = (root: string, files: readonly string[]): string => files.flatMap((f) => { try { return [`${f}:${statSync(path.join(root, f)).mtimeMs}`]; } catch { return []; } }).join(" ");
