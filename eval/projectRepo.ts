import * as fs from "node:fs";
import * as path from "node:path";

/** A key from the gitignored .env.eval, read directly so it never enters the process env. */
export const envEval = (key: string): string | undefined => {
	try {
		return new RegExp(`^${key}\\s*=\\s*(.+?)\\s*$`, "m").exec(fs.readFileSync(path.join(process.cwd(), ".env.eval"), "utf8"))?.[1]?.replace(/^["']|["']$/g, "");
	} catch {
		return undefined;
	}
};
/** The project the threadestimator scenarios work on. It is only ever copied. */
export const loadProjectRepo = (): string | undefined => envEval("KRONYX_EVAL_PROJECT_REPO");
