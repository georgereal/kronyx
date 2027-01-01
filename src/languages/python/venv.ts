/** The virtual environment a project keeps in its folder (vscode-free). */
import { existsSync } from "node:fs";
import * as path from "node:path";

/** The folders a project keeps its virtual environment in. */
const VENVS = [".venv", "venv", "env"];
/** The project's virtual environment made active, unless the user has made one active already. Without it `python3 -m pytest`
 *  asked the system's Python, which has none of the project's libraries. */
export function activeVenv(root: string): Record<string, string> | undefined {
	const dir = process.env.VIRTUAL_ENV ? undefined : VENVS.map((d) => path.join(root, d)).find((d) => existsSync(path.join(d, "pyvenv.cfg")));
	return dir ? { VIRTUAL_ENV: dir, PATH: [path.join(dir, process.platform === "win32" ? "Scripts" : "bin"), process.env.PATH ?? ""].join(path.delimiter) } : undefined;
}
