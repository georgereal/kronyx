import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";

/** A project file's text; undefined when it is not there or too large to be source (vscode-free). */
export const readText = (root: string, rel: string): string | undefined => {
	try {
		const abs = path.join(root, rel);
		return statSync(abs).size > 400_000 ? undefined : readFileSync(abs, "utf8");
	} catch { return undefined; }
};
