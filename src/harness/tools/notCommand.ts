/** Whether a plan's check can be run at all (vscode-free). A library's plan often names a call of its function, or the head
 *  of a test, where a command belongs (nemotron tiers-r5-node-pages: `paginate([...21 items...], 1, 10)` went to the shell,
 *  failed on its brackets, and led Next as a failing check for ten turns). */
import { spawnSync } from "node:child_process";

const CALL = /^(?:await\s+|new\s+)?[A-Za-z_$][\w$]*(?:\.[\w$]+)*\((?!\s*\)\s*\{)/;
const cache = new Map<string, boolean>();

export function notCommand(command: string): boolean {
	const text = command.trim();
	if (!text || CALL.test(text)) return true;
	let wrong = cache.get(text);
	if (wrong === undefined) {
		// Reads the text, runs nothing. Without bash there is no answer, and the check stays.
		const r = spawnSync("bash", ["-n", "-c", text], { encoding: "utf8", timeout: 5000 });
		wrong = !r.error && r.status !== 0 && /syntax error|unexpected EOF/.test(r.stderr ?? "");
		cache.set(text, wrong);
	}
	return wrong;
}
